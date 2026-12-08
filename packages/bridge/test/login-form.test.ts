import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { createBridge } from '../src/server';
import { BridgeClient } from '../../mcp/src/client';
import type { FormState, ServerMessage } from '../../shared/src/protocol';
import { createLoginFormController } from '../src/login-form';

const ownerToken = 'form-test-owner';
const agentToken = 'form-test-agent';

async function startMultiStepFixture() {
  let step1Trusted = false;
  let step2Trusted = false;
  let otpTrusted = false;
  let loginCount = 0;
  let mode: 'two-step-otp' | 'push-challenge' = 'two-step-otp';

  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');

    if (req.url === '/login') {
      res.end(`<!doctype html><html><head><title>Step 1</title></head><body>
        <h1>Sign in</h1>
        <form id="step1" method="post" action="/step2">
          <label for="email">Email address</label>
          <input id="email" name="email" type="email" autocomplete="username" required>
          <button type="submit">Next</button>
        </form>
        <script>
          let trusted = false;
          document.getElementById('email').addEventListener('keydown', e => { if (e.isTrusted) trusted = true; });
          document.getElementById('step1').addEventListener('submit', e => {
            e.preventDefault();
            fetch('/mark?step=1&trusted=' + (trusted ? '1' : '0')).then(() => { location.href = '/password'; });
          });
        </script>
      </body></html>`);
      return;
    }

    if (req.url === '/password') {
      res.end(`<!doctype html><html><head><title>Step 2</title></head><body>
        <h1>Enter password</h1>
        <form id="step2" method="post" action="/verify">
          <label for="password">Password</label>
          <input id="password" name="password" type="password" autocomplete="current-password" required>
          <button type="submit">Sign in</button>
        </form>
        <script>
          let trusted = false;
          document.getElementById('password').addEventListener('keydown', e => { if (e.isTrusted) trusted = true; });
          document.getElementById('step2').addEventListener('submit', e => {
            e.preventDefault();
            fetch('/mark?step=2&trusted=' + (trusted ? '1' : '0')).then(() => { location.href = '${mode === 'push-challenge' ? '/challenge' : '/otp'}'; });
          });
        </script>
      </body></html>`);
      return;
    }

    if (req.url === '/otp') {
      res.end(`<!doctype html><html><head><title>2FA</title></head><body>
        <h1>Verify it's you</h1>
        <form id="step3" method="post" action="/complete">
          <label for="otp">Verification code</label>
          <input id="otp" name="otp" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required>
          <button type="submit">Verify</button>
        </form>
        <script>
          let trusted = false;
          document.getElementById('otp').addEventListener('keydown', e => { if (e.isTrusted) trusted = true; });
          document.getElementById('step3').addEventListener('submit', e => {
            e.preventDefault();
            fetch('/mark?step=3&trusted=' + (trusted ? '1' : '0')).then(() => { location.href = '/complete'; });
          });
        </script>
      </body></html>`);
      return;
    }

    if (req.url === '/challenge') {
      res.end(`<!doctype html><html><head><title>Confirm on phone</title></head><body>
        <h1>Check your phone</h1>
        <p>Tap Yes on your phone and match number 42 to approve the sign-in.</p>
      </body></html>`);
      return;
    }

    if (req.url?.startsWith('/mark?')) {
      const parsed = new URL(req.url, 'http://localhost');
      const trusted = parsed.searchParams.get('trusted') === '1';
      if (parsed.searchParams.get('step') === '1') step1Trusted = trusted;
      if (parsed.searchParams.get('step') === '2') step2Trusted = trusted;
      if (parsed.searchParams.get('step') === '3') otpTrusted = trusted;
      res.end('ok');
      return;
    }

    if (req.url === '/complete') {
      loginCount++;
      res.writeHead(303, { Location: '/account', 'Set-Cookie': 'multi_step=ok; HttpOnly; Path=/' });
      res.end();
      return;
    }

    if (req.url === '/account' && req.headers.cookie?.includes('multi_step=ok')) {
      res.end('<!doctype html><html><head><title>Account</title></head><body><h1>Welcome back</h1></body></html>');
      return;
    }

    res.statusCode = 404;
    res.end('not found');
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    setMode(next: 'two-step-otp' | 'push-challenge') { mode = next; },
    get trusted() { return { step1: step1Trusted, step2: step2Trusted, otp: otpTrusted }; },
    get loginCount() { return loginCount; },
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

function connectOwner(bridgeUrl: string) {
  const ws = new WebSocket(bridgeUrl.replace(/^http/, 'ws') + '/ws');
  const received: ServerMessage[] = [];
  const listeners = new Set<(message: ServerMessage) => void>();
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const message = JSON.parse(String(data)) as ServerMessage;
    received.push(message);
    for (const listener of [...listeners]) listener(message);
  });
  const waitFor = <T extends ServerMessage>(predicate: (message: ServerMessage) => message is T, timeoutMs = 10_000, label = 'socket message') =>
    new Promise<T>((resolve, reject) => {
      const existing = received.find(predicate);
      if (existing) { resolve(existing); return; }
      const timer = setTimeout(() => { listeners.delete(onMessage); reject(new Error(`Timed out waiting for ${label}. Received: ${received.filter(m => m.type !== 'frame').map(m => m.type + ('state' in m ? `:${m.state.stage}[${m.state.fields.map(f => f.kind)}]` : '')).join(' ')}`)); }, timeoutMs);
      const onMessage = (message: ServerMessage) => {
        if (!predicate(message)) return;
        clearTimeout(timer);
        listeners.delete(onMessage);
        resolve(message);
      };
      listeners.add(onMessage);
    });
  return {
    ws,
    waitFor,
    send(payload: Record<string, unknown>) { ws.send(JSON.stringify(payload)); },
    async ready() {
      await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
      ws.send(JSON.stringify({ type: 'auth', token: ownerToken }));
      return waitFor((m): m is Extract<ServerMessage, { type: 'ready' }> => m.type === 'ready');
    },
    close() { ws.close(); },
  };
}

describe('guided form-first sign-in over bridge WebSocket', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  it('completes a two-step login + OTP with trusted keystrokes, rejects wrong origin, and hands back an authenticated browser', async () => {
    const fixture = await startMultiStepFixture(); cleanups.push(() => fixture.close());
    const bridge = await createBridge({ ownerToken, agentToken, port: 0, allowLocalUrls: true }); cleanups.push(() => bridge.close());
    const client = new BridgeClient({ url: bridge.url, token: agentToken });
    const req = await client.create({ agent: 'Form Test', title: 'Multi-step sign-in', url: `${fixture.origin}/login`, ttlSeconds: 120 });

    const approve = await fetch(`${bridge.url}/api/requests/${req.id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: '{}' });
    expect(approve.ok).toBe(true);

    const owner = connectOwner(bridge.url); cleanups.push(async () => owner.close());
    const ready = await owner.ready();
    expect(ready.info.formFillAvailable).toBe(true);
    owner.send({ type: 'watch', requestId: req.id });

    const initial = await owner.waitFor((m): m is Extract<ServerMessage, { type: 'form-state' }> => m.type === 'form-state' && m.state.stage === 'credentials');
    expect(initial.state.origin).toBe(fixture.origin);
    expect(initial.state.fields.map(f => f.kind)).toEqual(['email']);

    // Origin mismatch must be refused without typing anything.
    const badSubmitId = '11111111-1111-4111-8111-111111111111';
    owner.send({ type: 'form-submit', submitId: badSubmitId, expectedOrigin: 'https://wrong.example', values: [{ kind: 'email', value: 'user@example.invalid' }, { kind: 'password', value: 'synthetic-pass' }] });
    const refused = await owner.waitFor((m): m is Extract<ServerMessage, { type: 'form-result' }> => m.type === 'form-result' && m.submitId === badSubmitId);
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain('address changed');
    expect(fixture.trusted.step1).toBe(false);

    // So must a submission that does not say which site its owner was shown.
    const blindSubmitId = '55555555-5555-4555-8555-555555555555';
    owner.send({ type: 'form-submit', submitId: blindSubmitId, values: [{ kind: 'email', value: 'user@example.invalid' }, { kind: 'password', value: 'synthetic-pass' }] });
    const blind = await owner.waitFor((m): m is Extract<ServerMessage, { type: 'form-result' }> => m.type === 'form-result' && m.submitId === blindSubmitId);
    expect(blind).toMatchObject({ ok: false, state: { origin: fixture.origin } });
    expect(blind.message).toContain('Nothing was typed');
    expect(fixture.trusted.step1).toBe(false);

    // Submit both email and password together: bridge automatically completes Step 1 -> Step 2 and stops at OTP!
    const credSubmitId = '22222222-2222-4222-8222-222222222222';
    owner.send({ type: 'form-submit', submitId: credSubmitId, expectedOrigin: fixture.origin, values: [{ kind: 'email', value: 'user@example.invalid' }, { kind: 'password', value: 'synthetic-secret-99' }] });
    const afterCreds = await owner.waitFor((m): m is Extract<ServerMessage, { type: 'form-result' }> => m.type === 'form-result' && m.submitId === credSubmitId, 15_000);
    expect(afterCreds.ok).toBe(true);
    expect(afterCreds.state.stage).toBe('otp');
    expect(afterCreds.state.fields.map(f => f.kind)).toEqual(['otp']);
    expect(fixture.trusted.step1).toBe(true);
    expect(fixture.trusted.step2).toBe(true);

    // Submit OTP -> transitions to signed-in!
    const otpSubmitId = '33333333-3333-4333-8333-333333333333';
    owner.send({ type: 'form-submit', submitId: otpSubmitId, expectedOrigin: fixture.origin, values: [{ kind: 'otp', value: '482910' }] });
    const afterOtp = await owner.waitFor((m): m is Extract<ServerMessage, { type: 'form-result' }> => m.type === 'form-result' && m.submitId === otpSubmitId, 15_000);
    expect(afterOtp.ok).toBe(true);
    expect(afterOtp.state.stage).toBe('signed-in');
    expect(fixture.trusted.otp).toBe(true);
    expect(fixture.loginCount).toBe(1);

    // Hand back and verify the agent gets the authenticated session.
    const complete = await fetch(`${bridge.url}/api/requests/${req.id}/complete`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: '{}' });
    expect(complete.ok).toBe(true);
    const result = await client.get(req.id);
    expect(result.status).toBe('completed');
    const agentBrowser = await chromium.connectOverCDP(result.browser!.cdpUrl);
    try {
      const account = agentBrowser.contexts().flatMap(c => c.pages()).find(p => p.url() === `${fixture.origin}/account`);
      expect(account).toBeDefined();
      expect(await account!.locator('h1').textContent()).toBe('Welcome back');
    } finally {
      await agentBrowser.close();
    }
  }, 60_000);

  it('detects a push-2FA challenge without leaking page text', async () => {
    const fixture = await startMultiStepFixture(); cleanups.push(() => fixture.close());
    fixture.setMode('push-challenge');
    const bridge = await createBridge({ ownerToken, agentToken, port: 0, allowLocalUrls: true }); cleanups.push(() => bridge.close());
    const client = new BridgeClient({ url: bridge.url, token: agentToken });
    const req = await client.create({ agent: 'Challenge Test', title: 'Push 2FA sign-in', url: `${fixture.origin}/login`, ttlSeconds: 120 });

    await fetch(`${bridge.url}/api/requests/${req.id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: '{}' });
    const owner = connectOwner(bridge.url); cleanups.push(async () => owner.close());
    await owner.ready();
    owner.send({ type: 'watch', requestId: req.id });
    await owner.waitFor((m): m is Extract<ServerMessage, { type: 'form-state' }> => m.type === 'form-state' && m.state.stage === 'credentials');

    const submitId = '44444444-4444-4444-8444-444444444444';
    owner.send({ type: 'form-submit', submitId, expectedOrigin: fixture.origin, values: [{ kind: 'email', value: 'user@example.invalid' }, { kind: 'password', value: 'synthetic-secret-99' }] });
    const result = await owner.waitFor((m): m is Extract<ServerMessage, { type: 'form-result' }> => m.type === 'form-result' && m.submitId === submitId, 20_000);
    expect(result.ok).toBe(true);
    expect(result.state.stage).toBe('challenge');
    // Generic guidance only: never leaks raw page content like the number 42 in the state metadata.
    expect(result.state.hint).not.toContain('42');
    expect(JSON.stringify(result.state)).not.toContain('synthetic-secret-99');
  }, 60_000);

  it('detects Google, GitHub, and Apple sign-in buttons only when present and completes a popup OAuth flow', async () => {
    let idpSignedIn = false;
    let siteCompleted = false;

    const idpServer = createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      const parsed = new URL(req.url ?? '/', 'http://localhost');
      const ret = parsed.searchParams.get('returnTo') || '';
      if (parsed.pathname === '/oauth') {
        res.end(`<!doctype html><html><head><title>Google Sign-In</title></head><body>
          <h1>Sign in with Google</h1>
          <form id="f1" method="post" action="/oauth-pass">
            <label for="email">Email</label>
            <input id="email" name="email" type="email" autocomplete="username" required>
            <button type="submit">Next</button>
          </form>
          <script>document.getElementById('f1').addEventListener('submit', e => { e.preventDefault(); location.href = '/oauth-pass?returnTo=' + encodeURIComponent(${JSON.stringify(ret)}); });</script>
        </body></html>`);
        return;
      }
      if (parsed.pathname === '/oauth-pass') {
        res.end(`<!doctype html><html><head><title>Google Password</title></head><body>
          <h1>Enter password</h1>
          <form id="f2" method="post" action="/oauth-consent">
            <label for="pw">Password</label>
            <input id="pw" name="password" type="password" autocomplete="current-password" required>
            <button type="submit">Next</button>
          </form>
          <script>document.getElementById('f2').addEventListener('submit', e => { e.preventDefault(); location.href = '/oauth-consent?returnTo=' + encodeURIComponent(${JSON.stringify(ret)}); });</script>
        </body></html>`);
        return;
      }
      if (parsed.pathname === '/oauth-consent') {
        idpSignedIn = true;
        res.end(`<!doctype html><html><head><title>Consent</title></head><body>
          <h1>Continue to Example App?</h1>
          <button id="allow" type="button">Allow</button>
          <script>
            document.getElementById('allow').addEventListener('click', () => {
              const target = ${JSON.stringify(ret)};
              if (window.opener) { window.opener.location.href = target; window.close(); }
              else { location.href = target; }
            });
          </script>
        </body></html>`);
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });
    await new Promise<void>(resolve => idpServer.listen(0, '127.0.0.1', resolve));
    const idpOrigin = `http://127.0.0.1:${(idpServer.address() as AddressInfo).port}`;
    cleanups.push(() => new Promise<void>((resolve, reject) => idpServer.close(err => err ? reject(err) : resolve())));

    const siteServer = createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.url === '/plain-login') {
        res.end(`<!doctype html><html><head><title>Plain login</title></head><body>
          <form method="post" action="/account">
            <label for="u">Email</label><input id="u" type="email" required>
            <label for="p">Password</label><input id="p" type="password" required>
            <button type="submit">Sign in</button>
          </form>
          <footer>
            <a href="https://policies.google.com/privacy">Google Privacy Policy</a>
            <a href="https://github.com/example/repo">Follow us on GitHub</a>
            <a href="https://apps.apple.com/app/example">Download on the Apple App Store</a>
          </footer>
        </body></html>`);
        return;
      }
      if (req.url === '/sso-login') {
        const callbackUrl = `http://127.0.0.1:${(siteServer.address() as AddressInfo).port}/callback`;
        const oauthUrl = `${idpOrigin}/oauth?returnTo=${encodeURIComponent(callbackUrl)}`;
        res.end(`<!doctype html><html><head><title>SSO login</title></head><body>
          <h1>Sign in</h1>
          <button id="google-sso" type="button">Continue with Google</button>
          <a href="/auth/github">Sign in with GitHub</a>
          <form method="post" action="/account">
            <label for="u">Email</label><input id="u" type="email" required>
            <label for="p">Password</label><input id="p" type="password" required>
            <button type="submit">Sign in</button>
          </form>
          <footer>
            <a href="https://apps.apple.com/app/example">Download on the Apple App Store</a>
          </footer>
          <script>
            document.getElementById('google-sso').addEventListener('click', () => {
              window.open(${JSON.stringify(oauthUrl)}, 'oauth', 'width=420,height=640');
            });
          </script>
        </body></html>`);
        return;
      }
      if (req.url === '/callback') {
        siteCompleted = true;
        res.writeHead(303, { Location: '/account', 'Set-Cookie': 'sso_ok=1; HttpOnly; Path=/' });
        res.end();
        return;
      }
      if (req.url === '/account' && req.headers.cookie?.includes('sso_ok=1')) {
        res.end('<!doctype html><html><head><title>Dashboard</title></head><body><h1>SSO Dashboard</h1></body></html>');
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    });
    await new Promise<void>(resolve => siteServer.listen(0, '127.0.0.1', resolve));
    const siteOrigin = `http://127.0.0.1:${(siteServer.address() as AddressInfo).port}`;
    cleanups.push(() => new Promise<void>((resolve, reject) => siteServer.close(err => err ? reject(err) : resolve())));

    const bridge = await createBridge({ ownerToken, agentToken, port: 0, allowLocalUrls: true }); cleanups.push(() => bridge.close());
    const client = new BridgeClient({ url: bridge.url, token: agentToken });

    // 1) Plain login with footer Google/GitHub/Apple links must NOT report any SSO providers.
    const plainReq = await client.create({ agent: 'SSO Test', title: 'Plain login', url: `${siteOrigin}/plain-login`, ttlSeconds: 120 });
    await fetch(`${bridge.url}/api/requests/${plainReq.id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: '{}' });
    const owner = connectOwner(bridge.url); cleanups.push(async () => owner.close());
    await owner.ready();
    owner.send({ type: 'watch', requestId: plainReq.id });
    const plainState = await owner.waitFor((m): m is Extract<ServerMessage, { type: 'form-state' }> => m.type === 'form-state' && m.requestId === plainReq.id && m.state.stage === 'credentials');
    expect(plainState.state.providers).toBeUndefined();
    owner.send({ type: 'unwatch' });
    await fetch(`${bridge.url}/api/requests/${plainReq.id}/deny`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: '{}' });

    // 2) SSO login page reports ONLY Google + GitHub (not footer Apple link), opens OAuth popup, and completes handback.
    const ssoReq = await client.create({ agent: 'SSO Test', title: 'SSO login', url: `${siteOrigin}/sso-login`, ttlSeconds: 120 });
    await fetch(`${bridge.url}/api/requests/${ssoReq.id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: '{}' });
    owner.send({ type: 'watch', requestId: ssoReq.id });
    const ssoState = await owner.waitFor((m): m is Extract<ServerMessage, { type: 'form-state' }> => m.type === 'form-state' && m.requestId === ssoReq.id && m.state.stage === 'credentials');
    expect(ssoState.state.providers?.map(p => p.provider)).toEqual(['google', 'github']);

    // Origin mismatch on form-sso must be rejected without clicking.
    const badSsoId = '55555555-5555-4555-8555-555555555555';
    owner.send({ type: 'form-sso', submitId: badSsoId, provider: 'google', expectedOrigin: 'https://wrong.example' });
    const badSsoResult = await owner.waitFor((m): m is Extract<ServerMessage, { type: 'form-result' }> => m.type === 'form-result' && m.submitId === badSsoId);
    expect(badSsoResult.ok).toBe(false);
    expect(badSsoResult.message).toContain('address changed');

    // Click Google SSO -> opens popup on idpOrigin with email field.
    const ssoId = '66666666-6666-4666-8666-666666666666';
    owner.send({ type: 'form-sso', submitId: ssoId, provider: 'google', expectedOrigin: siteOrigin });
    const afterSso = await owner.waitFor((m): m is Extract<ServerMessage, { type: 'form-result' }> => m.type === 'form-result' && m.submitId === ssoId, 15_000);
    expect(afterSso.ok).toBe(true);
    expect(afterSso.state.origin).toBe(idpOrigin);
    expect(afterSso.state.stage).toBe('credentials');
    expect(afterSso.state.fields.map(f => f.kind)).toEqual(['email']);

    // Fill 2-step credentials on IdP -> lands on consent page (must NOT falsely report signed-in!).
    const idpSubmitId = '77777777-7777-4777-8777-777777777777';
    owner.send({ type: 'form-submit', submitId: idpSubmitId, expectedOrigin: idpOrigin, values: [{ kind: 'email', value: 'me@gmail.invalid' }, { kind: 'password', value: 'synthetic-google-pass' }] });
    const afterIdp = await owner.waitFor((m): m is Extract<ServerMessage, { type: 'form-result' }> => m.type === 'form-result' && m.submitId === idpSubmitId, 15_000);
    expect(afterIdp.ok).toBe(true);
    expect(idpSignedIn).toBe(true);
    expect(afterIdp.state.stage).toBe('browser');
    expect(afterIdp.state.origin).toBe(idpOrigin);

    // Click Allow button in consent popup via Enter/Tab or click -> popup closes -> opener navigates to /account -> signed-in!
    owner.send({ type: 'key', key: 'Tab' });
    owner.send({ type: 'key', key: 'Enter' });
    await expect.poll(() => siteCompleted, { timeout: 10_000 }).toBe(true);
    owner.send({ type: 'inspect-form' });
    const finalState = await owner.waitFor((m): m is Extract<ServerMessage, { type: 'form-state' }> => m.type === 'form-state' && m.requestId === ssoReq.id && m.state.stage === 'signed-in', 10_000);
    expect(finalState.state.origin).toBe(siteOrigin);
  }, 60_000);

  it('reads a box that takes a username or an email as a username box, and a logo with a name as one provider', async () => {
    const browser = await chromium.launch();
    cleanups.push(() => browser.close());
    const page = await browser.newPage();
    const forms: Record<string, string> = {
      '/github': '<label for=u>Username or email address</label><input id=u name=login autocomplete=username><input type=password>',
      '/phone': '<label for=u>Email or phone</label><input id=u type=text name=identifier><input type=password>',
      '/email': '<label for=u>Email</label><input id=u name=login_email autocomplete=username><input type=password>',
      '/named': '<label for=u>Email</label><input id=u type=email><input type=password><button type=button><svg><title>GitHub</title></svg>GitHub</button><button type=button>SSO</button>',
      '/none': '<button type=button>GitHub</button>',
    };
    await page.route('https://forms.example/**', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><form>${forms[new URL(route.request().url()).pathname]}</form>` }));
    const inspect = async (path: string) => {
      await page.goto(`https://forms.example${path}`);
      return createLoginFormController(() => page, page.url()).inspect();
    };
    const kinds = async (path: string) => (await inspect(path)).fields.map(item => item.kind);
    expect(await kinds('/github')).toEqual(['username', 'password']);
    expect(await kinds('/phone')).toEqual(['username', 'password']);
    expect(await kinds('/email')).toEqual(['email', 'password']);
    expect(await kinds('/named')).toEqual(['email', 'password']);
    expect((await inspect('/named')).providers?.map(item => item.provider)).toEqual(['github']);
    expect((await inspect('/none')).providers).toBeUndefined();
  }, 60_000);
});

describe('which boxes the sign-in form fills', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); });

  /** A page in a real browser, and everything its forms sent. */
  async function site(html: string, options: { answer?: string } = {}) {
    const sent: string[] = [];
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += String(chunk); });
      request.on('end', () => {
        if (request.method === 'POST' || request.url!.includes('?')) sent.push(`${request.url} ${body}`.trim());
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.end(request.url === '/' && request.method === 'GET' ? `<!doctype html><title>Synthetic</title>${html}` : options.answer ?? '<h1>Account</h1>');
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const browser = await chromium.launch(process.env.KEEP_SAFE_CHROMIUM_PATH ? { executablePath: process.env.KEEP_SAFE_CHROMIUM_PATH } : {});
    cleanup.push(() => browser.close());
    const page = await browser.newPage();
    await page.goto(`${origin}/`);
    return { origin, sent, page, form: createLoginFormController(() => page, `${origin}/`) };
  }
  const login = [{ kind: 'username' as const, value: 'synthetic-user' }, { kind: 'password' as const, value: 'synthetic-pass' }];
  const loginForm = '<form method=post action=/login><label>Username<input name=user></label><label>Password<input name=pass type=password></label><button>Log in</button></form>';

  it.each([
    ['a search box in the header', `<header><form action=/search><input type=text name=q placeholder="Search the site"><button>Go</button></form></header>${loginForm}`],
    ['a search box outside any form', `<input type=text id=find aria-label="Search products">${loginForm}`],
    ['a newsletter box', `<form action=/news method=post><input type=email name=news placeholder="Your email"><button>Subscribe</button></form>${loginForm}<form action=/news method=post><input type=email name=more placeholder="Your email"><button>Subscribe</button></form>`],
    ['a guest checkout', `<form action=/guest method=post><label>Email<input type=email name=guest></label><button>Continue</button></form>${loginForm}`],
  ])('signs in beside %s', async (_name, html) => {
    const { origin, sent, form } = await site(html);
    expect((await form.inspect()).fields.map(field => field.kind)).toEqual(['username', 'password']);
    expect((await form.submit(login, origin)).ok).toBe(true);
    // Nothing the owner typed went anywhere but the sign-in.
    expect(sent).toEqual(['/login user=synthetic-user&pass=synthetic-pass']);
  }, 60_000);

  it('still finds a username box that is not in the password box’s form, and a page that only asks for a password', async () => {
    const apart = await site('<label>Email<input type=email id=mail></label><form method=post action=/login><label>Password<input name=pass type=password></label><button>Log in</button></form>');
    expect((await apart.form.inspect()).fields.map(field => field.kind)).toEqual(['email', 'password']);
    const formless = await site('<header><form action=/search><input name=q></form></header><div><input aria-label="Username"><input type=password aria-label="Password"><button>Sign in</button></div>');
    expect((await formless.form.inspect()).fields.map(field => field.kind)).toEqual(['username', 'password']);
    const second = await site('<header><form action=/search><input name=q></form></header><form method=post action=/login><input name=pass type=password><button>Log in</button></form>');
    expect((await second.form.inspect()).fields.map(field => field.kind)).toEqual(['password']);
  }, 60_000);

  /** One box per digit, moving the focus along as sites do. */
  const digits = (after = '', box = 'maxlength=1') => `<form method=post action=/code><label>Verification code<input name=c0 autocomplete=one-time-code inputmode=numeric ${box}></label>${[1, 2, 3, 4, 5].map(index => `<input name=c${index} inputmode=numeric ${box} aria-label="Digit ${index + 1}">`).join('')}<button>Verify</button></form>
<script>const boxes = [...document.querySelectorAll('input')]; boxes.forEach((box, index) => box.addEventListener('input', () => { ${after} if (box.value && boxes[index + 1]) boxes[index + 1].focus(); }));</script>`;
  const code = [{ kind: 'otp' as const, value: '123456' }];
  const whole = '/code c0=1&c1=2&c2=3&c3=4&c4=5&c5=6';

  it.each([
    ['moves on at once', digits()],
    ['moves on after a moment', digits().replace('boxes[index + 1].focus()', 'setTimeout(() => boxes[index + 1].focus(), 20)')],
    ['has narrow boxes without a length', digits('', 'style="width:40px"')],
  ])('types a code into a page with a box per digit that %s', async (_name, html) => {
    const { origin, sent, form } = await site(html);
    expect((await form.inspect()).stage).toBe('otp');
    expect(await form.submit(code, origin)).toMatchObject({ ok: true, state: { stage: 'signed-in' } });
    expect(sent).toEqual([whole]);
  }, 60_000);

  it.each([
    ['a box per digit', digits('if (boxes.every(item => item.value)) boxes[0].form.submit();'), whole],
    ['one box', `<form method=post action=/code><label>Verification code<input name=code autocomplete=one-time-code maxlength=6 oninput="if (value.length === 6) form.submit()"></label><button>Verify</button></form>`, '/code code=123456'],
  ])('sends a code once to a page with %s that sends it by itself', async (_name, html, expected) => {
    const { origin, sent, form } = await site(html);
    expect(await form.submit(code, origin)).toMatchObject({ ok: true, state: { stage: 'signed-in' } });
    expect(sent).toEqual([expected]);
  }, 60_000);

  it.each([
    ['a box per digit that takes digit keys only', digits().replaceAll('inputmode=numeric', 'inputmode=numeric onkeydown="if (event.keyCode < 48 || event.keyCode > 57) event.preventDefault()"'), code, [whole]],
    ['a username box that checks which key was pressed', loginForm.replace('<input name=user>', '<input name=user onkeydown="if (!event.code || !event.keyCode) event.preventDefault()">'), login, ['/login user=synthetic-user&pass=synthetic-pass']],
  ])('types through the fast debugging session into %s', async (_name, html, values, expected) => {
    // The managed browser types over its own debugging session. Its key presses
    // carry the key's code, as a keyboard's do, or such boxes drop them.
    const { origin, sent, page } = await site(html);
    const session = await page.context().newCDPSession(page);
    const form = createLoginFormController(() => page, `${origin}/`, () => session);
    expect((await form.submit(values, origin)).ok).toBe(true);
    expect(sent).toEqual(expected);
  }, 60_000);

  it('shows the code card again when a page refuses the code it sent by itself', async () => {
    const again = '<!doctype html><form method=post action=/code><label>Verification code<input name=code autocomplete=one-time-code maxlength=6></label><button>Verify</button></form>';
    const { origin, sent, form } = await site(`<form method=post action=/code><label>Verification code<input name=code autocomplete=one-time-code maxlength=6 oninput="if (value.length === 6) form.submit()"></label><button>Verify</button></form>`, { answer: again });
    expect(await form.submit(code, origin)).toMatchObject({ ok: true, state: { stage: 'otp' } });
    expect(sent).toEqual(['/code code=123456']);
  }, 60_000);

  it('types a code in the page as the installed bridge runs it, through tsx', async () => {
    // tsx wraps a function inside another in a helper that no page has. These
    // tests are compiled without it, so a page function that nests one passes
    // all of them and fails for everybody.
    const { origin, sent } = await site(digits());
    const script = `import { chromium } from 'playwright';
import { createLoginFormController } from ${JSON.stringify(pathToFileURL(resolve('packages/bridge/src/login-form.ts')).href)};
const browser = await chromium.launch(process.env.KEEP_SAFE_CHROMIUM_PATH ? { executablePath: process.env.KEEP_SAFE_CHROMIUM_PATH } : {});
const page = await browser.newPage();
await page.goto(${JSON.stringify(`${origin}/`)});
const result = await createLoginFormController(() => page, ${JSON.stringify(`${origin}/`)}).submit([{ kind: 'otp', value: '123456' }], ${JSON.stringify(origin)});
await browser.close();
console.log(JSON.stringify({ ok: result.ok, message: result.message }));`;
    const output = await new Promise<string>((done, fail) => execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: resolve('.'), timeout: 45_000 }, (error, stdout, stderr) => error ? fail(new Error(stderr)) : done(stdout)));
    expect(JSON.parse(output)).toEqual({ ok: true });
    expect(sent).toEqual([whole]);
  }, 60_000);

  it('does not follow the focus of a code out of its own boxes', async () => {
    // Another form, another kind of box, and an ordinary box beside the first.
    for (const target of ['<form><input id=other maxlength=1 inputmode=numeric></form>', '', '']) {
      const beside = target ? '' : '<input id=other name=other>';
      const { origin, page, form } = await site(`<form method=post action=/code><label>Verification code<input id=first name=c0 autocomplete=one-time-code maxlength=1></label>${beside}<button>Verify</button></form>${target}<script>first.addEventListener('input', () => other.focus())</script>`);
      expect((await form.submit(code, origin)).ok).toBe(false);
      expect((await page.locator('#other').inputValue()).length).toBeLessThanOrEqual(1);
    }
  }, 60_000);
});
