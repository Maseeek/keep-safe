import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { access, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createBridge } from '../src/server';
import { isHighRiskOrigin } from '../src/site-profiles';
import { BridgeClient } from '../../mcp/src/client';
import type { ServerMessage, SiteProfile } from '../../shared/src/protocol';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); });

async function startSessionSite() {
  let validToken = 'session-v1';
  let logins = 0;
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const authed = req.headers.cookie?.includes(`ks_sess=${validToken}`);
    if (req.url === '/login') {
      if (authed) {
        res.writeHead(303, { Location: '/dashboard' });
        res.end();
        return;
      }
      res.end(`<!doctype html><html><head><title>Sign in</title></head><body>
        <h1>Sign in</h1>
        <form method="post" action="/submit">
          <label for="u">Email</label><input id="u" name="email" type="email" autocomplete="username">
          <label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password">
          <button type="submit">Sign in</button>
        </form>
      </body></html>`);
      return;
    }
    if (req.url === '/submit' && req.method === 'POST') {
      logins++;
      res.writeHead(303, { Location: '/dashboard', 'Set-Cookie': `ks_sess=${validToken}; HttpOnly; Path=/` });
      res.end();
      return;
    }
    if (req.url === '/dashboard') {
      if (!authed) {
        res.writeHead(303, { Location: '/login' });
        res.end();
        return;
      }
      res.end('<!doctype html><html><head><title>Dashboard</title></head><body><h1>Welcome back</h1></body></html>');
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    get logins() { return logins; },
    invalidateServerSession() { validToken = `session-v2-${Date.now()}`; },
    close: () => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())),
  };
}

async function openWs(url: string, token: string) {
  const ws = new WebSocket(url.replace(/^http/, 'ws') + '/ws');
  const queue: ServerMessage[] = [];
  const waiters: Array<(msg: ServerMessage) => void> = [];
  ws.on('message', raw => {
    const parsed = JSON.parse(raw.toString()) as ServerMessage;
    const w = waiters.shift();
    if (w) w(parsed);
    else queue.push(parsed);
  });
  const next = () => queue.length ? Promise.resolve(queue.shift()!) : new Promise<ServerMessage>(resolve => waiters.push(resolve));
  await new Promise<void>(resolve => ws.once('open', resolve));
  ws.send(JSON.stringify({ type: 'auth', token }));
  const ready = await next();
  expect(ready.type).toBe('ready');
  const waitFor = async <T extends ServerMessage['type']>(type: T, timeoutMs = 15_000): Promise<Extract<ServerMessage, { type: T }>> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const msg = await Promise.race([next(), new Promise<null>(r => setTimeout(() => r(null), Math.max(50, deadline - Date.now())))]);
      if (!msg) break;
      if (msg.type === type) return msg as Extract<ServerMessage, { type: T }>;
    }
    throw new Error(`Timed out waiting for ${type}`);
  };
  return { ws, waitFor };
}

describe('persistent site profiles & optional per-site auto-approve (#22)', () => {
  it('classifies high-risk origins conservatively and allows low-risk sites', () => {
    expect(isHighRiskOrigin('https://github.com')).toBe(true);
    expect(isHighRiskOrigin('https://accounts.google.com')).toBe(true);
    expect(isHighRiskOrigin('https://dashboard.stripe.com')).toBe(true);
    expect(isHighRiskOrigin('https://my.hsbc.co.uk')).toBe(true);
    expect(isHighRiskOrigin('https://sso.company.example')).toBe(true);
    // A dot at the end of the name reaches the same site.
    for (const origin of ['https://github.com.', 'https://accounts.google.com.', 'https://my.hsbc.co.uk.']) expect(isHighRiskOrigin(origin), origin).toBe(true);
    expect(isHighRiskOrigin('https://docs.example.org')).toBe(false);
    expect(isHighRiskOrigin('http://127.0.0.1:4321')).toBe(false);
  });

  it('persists session cookies across separate requests, supports low-risk auto-approve + fallback, and wipes immediately on revoke or expiry', async () => {
    const profilesDir = await mkdtemp(join(tmpdir(), 'keep-safe-profiles-'));
    cleanup.push(() => rm(profilesDir, { recursive: true, force: true }));
    const site = await startSessionSite();
    cleanup.push(() => site.close());
    let fakeNow = Date.now();
    const ownerToken = 'a'.repeat(64);
    const agentToken = 'b'.repeat(64);
    const bridge = await createBridge({
      ownerToken,
      agentToken,
      port: 0,
      allowLocalUrls: true,
      profilesDir,
      now: () => fakeNow,
      expiryIntervalMs: 60_000,
    });
    cleanup.push(() => bridge.close());
    const agent = new BridgeClient({ url: bridge.url, token: agentToken });
    const ownerCall = async <T>(path: string, init?: RequestInit) => {
      const res = await fetch(bridge.url + path, {
        ...init,
        headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json', ...init?.headers },
      });
      return { status: res.status, data: await res.json() as T };
    };

    // 1) Sign in on Request 1 and opt in to Keep signed in (24h).
    const req1 = await agent.create({ agent: 'Profile Agent', title: 'Initial sign-in', url: `${site.origin}/login`, ttlSeconds: 30 });
    expect(req1.savedSession).toBeUndefined();
    expect((await ownerCall(`/api/requests/${req1.id}/approve`, { method: 'POST', body: '{}' })).status).toBe(200);
    const sock1 = await openWs(bridge.url, ownerToken);
    cleanup.push(async () => sock1.ws.close());
    sock1.ws.send(JSON.stringify({ type: 'watch', requestId: req1.id }));
    await sock1.waitFor('frame');
    sock1.ws.send(JSON.stringify({
      type: 'form-submit',
      submitId: '11111111-1111-4111-8111-111111111111',
      expectedOrigin: site.origin,
      values: [{ kind: 'email', value: 'user@example.invalid' }, { kind: 'password', value: 'synthetic-pass-1' }],
    }));
    const submitted = await sock1.waitFor('form-result');
    expect(submitted.ok).toBe(true);
    expect(submitted.state.stage).toBe('signed-in');
    expect(site.logins).toBe(1);

    const completed1 = await ownerCall(`/api/requests/${req1.id}/complete`, {
      method: 'POST',
      body: JSON.stringify({ keepSignedIn: { ttlHours: 24 } }),
    });
    expect(completed1.status).toBe(200);
    sock1.ws.close();

    // Verify profile appears in GET /api/profiles and directory exists on disk.
    const listed = await ownerCall<{ profiles: SiteProfile[] }>('/api/profiles');
    expect(listed.status).toBe(200);
    expect(listed.data.profiles).toHaveLength(1);
    const savedProfile = listed.data.profiles[0];
    expect(savedProfile.origin).toBe(site.origin);
    expect(savedProfile.autoApprove).toBe(false);
    expect(savedProfile.highRisk).toBe(false);

    // Expire Request 1 so its browser closes and releases the profile directory.
    fakeNow += 35_000;
    await ownerCall('/api/profiles'); // triggers expire()
    await new Promise(r => setTimeout(r, 300));

    // 2) Enable auto-approve on this low-risk site and create Request 2 -> auto-completes without login!
    const policy = await ownerCall<{ profile: SiteProfile }>(`/api/profiles/${savedProfile.id}/policy`, {
      method: 'POST',
      body: JSON.stringify({ autoApprove: true }),
    });
    expect(policy.status).toBe(200);
    expect(policy.data.profile.autoApprove).toBe(true);

    const req2 = await agent.create({ agent: 'Profile Agent', title: 'Reuse saved session', url: `${site.origin}/login`, ttlSeconds: 30 });
    expect(req2.savedSession?.profileId).toBe(savedProfile.id);
    const waited2 = await agent.wait(req2.id, 15);
    expect(waited2.status).toBe('completed');
    expect(waited2.savedSession?.autoApproved).toBe(true);
    expect(site.logins).toBe(1); // Did NOT log in again!
    const agentBrowser = await chromium.connectOverCDP(waited2.browser!.cdpUrl);
    try {
      const page = agentBrowser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith(site.origin));
      expect(page?.url()).toBe(`${site.origin}/dashboard`);
      expect(await page!.locator('h1').textContent()).toBe('Welcome back');
    } finally {
      await agentBrowser.close();
    }

    // Expire Request 2 so its browser closes.
    fakeNow += 35_000;
    await ownerCall('/api/profiles');
    await new Promise(r => setTimeout(r, 300));

    // 3) Invalidate cookie on website -> Request 3 detects login form and falls back to pending!
    site.invalidateServerSession();
    const req3 = await agent.create({ agent: 'Profile Agent', title: 'Expired site session', url: `${site.origin}/login`, ttlSeconds: 30 });
    await new Promise(r => setTimeout(r, 1500));
    const checked3 = await agent.get(req3.id);
    expect(checked3.status).toBe('pending');
    expect(checked3.browser).toBeUndefined();

    // 4) Instant revoke & wipe deletes the profile directory from disk immediately.
    const beforeDirs = (await readdir(profilesDir)).filter(name => !name.endsWith('.json'));
    expect(beforeDirs.length).toBe(1);
    const profileFolder = join(profilesDir, beforeDirs[0]);
    expect(await ownerCall(`/api/profiles/${savedProfile.id}/revoke`, { method: 'POST', body: '{}' })).toMatchObject({ status: 200 });
    expect((await ownerCall<{ profiles: SiteProfile[] }>('/api/profiles')).data.profiles).toEqual([]);
    await expect(access(profileFolder)).rejects.toThrow();
  }, 90_000);

  it('renews a saved session for longer, with the sign-in it holds', async () => {
    const profilesDir = await mkdtemp(join(tmpdir(), 'keep-safe-profiles-renew-'));
    cleanup.push(() => rm(profilesDir, { recursive: true, force: true }));
    const site = await startSessionSite();
    cleanup.push(() => site.close());
    let fakeNow = Date.now();
    const ownerToken = 'a'.repeat(64); const agentToken = 'b'.repeat(64);
    const bridge = await createBridge({ ownerToken, agentToken, port: 0, allowLocalUrls: true, profilesDir, now: () => fakeNow, expiryIntervalMs: 60_000 });
    cleanup.push(() => bridge.close());
    const agent = new BridgeClient({ url: bridge.url, token: agentToken });
    const call = async (path: string, body?: unknown) => {
      const response = await fetch(bridge.url + path, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, data: await response.json() as { error?: string; profiles?: SiteProfile[] } };
    };
    /** One request from approval to handback, and the browser the agent gets. */
    const session = async (ttlHours: number | undefined, signIn = false) => {
      const request = await agent.create({ agent: 'Renewal Agent', title: 'Session', url: `${site.origin}/login`, ttlSeconds: 60 });
      expect((await call(`/api/requests/${request.id}/approve`, {})).status).toBe(200);
      const socket = await openWs(bridge.url, ownerToken);
      cleanup.push(async () => socket.ws.close());
      socket.ws.send(JSON.stringify({ type: 'watch', requestId: request.id }));
      await socket.waitFor('frame');
      if (signIn) {
        socket.ws.send(JSON.stringify({ type: 'form-submit', submitId: '11111111-1111-4111-8111-111111111111', expectedOrigin: site.origin, values: [{ kind: 'email', value: 'user@example.invalid' }, { kind: 'password', value: 'synthetic-pass-1' }] }));
        expect((await socket.waitFor('form-result', 25_000)).ok).toBe(true);
      }
      const completed = await call(`/api/requests/${request.id}/complete`, ttlHours ? { keepSignedIn: { ttlHours } } : {});
      expect(completed).toMatchObject({ status: 200 });
      socket.ws.close();
      const handed = await agent.get(request.id);
      const browser = await chromium.connectOverCDP(handed.browser!.cdpUrl);
      const context = browser.contexts()[0];
      const found = { url: context.pages().map(page => page.url()).find(url => url.startsWith(site.origin)), expires: (await context.cookies([site.origin])).find(cookie => cookie.name === 'ks_sess')?.expires ?? 0 };
      await browser.close();
      // Past its deadline the browser closes and lets go of the profile folder.
      fakeNow += 65_000;
      await call('/api/profiles');
      await new Promise(resolve => setTimeout(resolve, 2500));
      return found;
    };
    const ends = async () => Date.parse((await call('/api/profiles')).data.profiles![0].expiresAt);
    await session(24, true);
    expect(site.logins).toBe(1);
    expect(await ends()).toBeLessThan(fakeNow + 25 * 3_600_000);
    // The owner reuses it and chooses to stay signed in for a week.
    expect((await session(168)).url).toBe(`${site.origin}/dashboard`);
    expect(await ends()).toBeGreaterThan(fakeNow + 160 * 3_600_000);
    expect(await readdir(profilesDir)).toHaveLength(2);
    // The website's own cookie lasts as long as the session that was promised.
    const last = await session(undefined);
    expect(last.url).toBe(`${site.origin}/dashboard`);
    expect(last.expires * 1000).toBeGreaterThan(fakeNow + 160 * 3_600_000);
    expect(site.logins).toBe(1);
  }, 120_000);

  it('never acts on a saved session the owner has approved themselves', async () => {
    const profilesDir = await mkdtemp(join(tmpdir(), 'keep-safe-profiles-owner-'));
    cleanup.push(() => rm(profilesDir, { recursive: true, force: true }));
    const origin = 'https://docs.example.org';
    const ownerToken = 'c'.repeat(64); const agentToken = 'd'.repeat(64);
    let fakeNow = Date.now();
    let hold: Promise<void> = Promise.resolve();
    let stage = 'browser'; let asked = 0; let closed = 0; let handed = 0;
    let preparing: Promise<void> = Promise.resolve();
    const bridge = await createBridge({
      ownerToken, agentToken, port: 0, profilesDir, now: () => fakeNow, expiryIntervalMs: 60_000,
      browserFactory: async () => ({
        cdpUrl: 'http://127.0.0.1:9', pageUrl: `${origin}/`,
        async frame() { return { data: 'aW1hZ2U=', width: 390, height: 720, url: `${origin}/` }; }, async input() {}, async saveProfile() {}, async close() { closed++; },
        async inspectForm() { if (asked++ === 0) await hold; return { stage, origin, fields: [] }; },
        async prepareHandoff() { handed++; await preparing; },
      }) as never,
    });
    cleanup.push(() => bridge.close());
    const agent = new BridgeClient({ url: bridge.url, token: agentToken });
    const owner = (path: string, body: unknown = {}) => fetch(bridge.url + path, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const watch = async (id: string) => {
      const socket = await openWs(bridge.url, ownerToken); cleanup.push(async () => socket.ws.close());
      socket.ws.send(JSON.stringify({ type: 'watch', requestId: id }));
      await expect.poll(async () => (await agent.get(id)).status).toBe('active');
      return socket;
    };
    const endAll = async () => { fakeNow += 130_000; await fetch(`${bridge.url}/api/profiles`, { headers: { Authorization: `Bearer ${ownerToken}` } }); await new Promise(resolve => setTimeout(resolve, 200)); asked = closed = handed = 0; };
    const first = await agent.create({ agent: 'Agent', title: 'First', url: `${origin}/login`, ttlSeconds: 120 });
    await owner(`/api/requests/${first.id}/approve`);
    (await watch(first.id)).ws.close();
    expect((await owner(`/api/requests/${first.id}/complete`, { keepSignedIn: { ttlHours: 24, autoApprove: true } })).status).toBe(200);
    await endAll();

    // Past sign-in, or on a sign-in page: either way the owner has it by the time the page was read.
    for (const seen of ['browser', 'credentials']) {
      stage = seen;
      let release!: () => void; hold = new Promise(resolve => { release = resolve; });
      const request = await agent.create({ agent: 'Agent', title: 'Again', url: `${origin}/login`, ttlSeconds: 120 });
      await expect.poll(() => asked).toBe(1);
      expect((await owner(`/api/requests/${request.id}/approve`)).status).toBe(200);
      const socket = await watch(request.id);
      release();
      await new Promise(resolve => setTimeout(resolve, 250));
      const now = await agent.get(request.id);
      expect([seen, now.status, now.browser, handed, closed]).toEqual([seen, 'active', undefined, 0, 0]);
      // Only their own handback gives it to the agent.
      expect((await owner(`/api/requests/${request.id}/complete`)).status).toBe(200);
      expect((await agent.get(request.id)).browser).toBeDefined();
      socket.ws.close();
      await endAll();
    }

    // Approved or declined while the unattended handback is being prepared: the owner's choice stands.
    stage = 'browser'; hold = Promise.resolve();
    for (const choice of ['approve', 'deny'] as const) {
      let release!: () => void; preparing = new Promise(resolve => { release = resolve; });
      const request = await agent.create({ agent: 'Agent', title: 'Again', url: `${origin}/login`, ttlSeconds: 120 });
      await expect.poll(() => handed).toBe(1);
      expect((await owner(`/api/requests/${request.id}/${choice}`)).status).toBe(200);
      release();
      await new Promise(resolve => setTimeout(resolve, 250));
      const now = await agent.get(request.id);
      expect([now.status, now.browser]).toEqual([choice === 'approve' ? 'approved' : 'denied', undefined]);
      preparing = Promise.resolve();
      await endAll();
    }
  }, 60_000);

  it('automatically wipes expired profiles on expiry pass', async () => {
    const profilesDir = await mkdtemp(join(tmpdir(), 'keep-safe-profiles-exp-'));
    cleanup.push(() => rm(profilesDir, { recursive: true, force: true }));
    const site = await startSessionSite();
    cleanup.push(() => site.close());
    let fakeNow = Date.now();
    const ownerToken = 'c'.repeat(64);
    const agentToken = 'd'.repeat(64);
    const bridge = await createBridge({
      ownerToken, agentToken, port: 0, allowLocalUrls: true, profilesDir, now: () => fakeNow, expiryIntervalMs: 60_000,
    });
    cleanup.push(() => bridge.close());
    const agent = new BridgeClient({ url: bridge.url, token: agentToken });
    const ownerCall = async (path: string, body?: unknown) => fetch(bridge.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    const req = await agent.create({ agent: 'Expiry Agent', title: 'Short profile', url: `${site.origin}/login`, ttlSeconds: 30 });
    await ownerCall(`/api/requests/${req.id}/approve`, {});
    const sock = await openWs(bridge.url, ownerToken);
    cleanup.push(async () => sock.ws.close());
    sock.ws.send(JSON.stringify({ type: 'watch', requestId: req.id }));
    await sock.waitFor('frame');
    await ownerCall(`/api/requests/${req.id}/complete`, { keepSignedIn: { ttlHours: 1 } });
    sock.ws.close();

    const dirsBefore = (await readdir(profilesDir)).filter(name => !name.endsWith('.json'));
    expect(dirsBefore.length).toBe(1);

    // Advance past 1 hour TTL and trigger expiry cleanup.
    fakeNow += 2 * 60 * 60 * 1000;
    const res = await ownerCall('/api/profiles');
    expect((await res.json() as { profiles: SiteProfile[] }).profiles).toEqual([]);
    await expect(access(join(profilesDir, dirsBefore[0]))).rejects.toThrow();
  }, 60_000);

  it('gives a saved session to the agent unattended only when the page is seen to be past sign-in on that site', async () => {
    const profilesDir = await mkdtemp(join(tmpdir(), 'keep-safe-profiles-'));
    cleanup.push(() => rm(profilesDir, { recursive: true, force: true }));
    const origin = 'https://docs.example.org';
    let inspect: () => Promise<unknown> = async () => ({ stage: 'browser', origin, fields: [] });
    let handed = 0;
    let fakeNow = Date.now();
    const ownerToken = 'c'.repeat(64);
    const agentToken = 'd'.repeat(64);
    const bridge = await createBridge({
      ownerToken, agentToken, port: 0, profilesDir, now: () => fakeNow, expiryIntervalMs: 60_000,
      browserFactory: async () => ({
        cdpUrl: 'http://127.0.0.1:9', pageUrl: `${origin}/`,
        async frame() { throw new Error('not used'); }, async input() {}, async saveProfile() {}, async close() {},
        inspectForm: () => inspect(), async prepareHandoff() { handed++; },
      }) as never,
    });
    cleanup.push(() => bridge.close());
    const agent = new BridgeClient({ url: bridge.url, token: agentToken });
    const ownerCall = (path: string, body: unknown) => fetch(bridge.url + path, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const first = await agent.create({ agent: 'Agent', title: 'First', url: `${origin}/login`, ttlSeconds: 120 });
    await ownerCall(`/api/requests/${first.id}/approve`, {});
    const socket = await openWs(bridge.url, ownerToken); cleanup.push(async () => socket.ws.close());
    socket.ws.send(JSON.stringify({ type: 'watch', requestId: first.id }));
    await expect.poll(async () => (await agent.get(first.id)).status).toBe('active');
    expect((await ownerCall(`/api/requests/${first.id}/complete`, { keepSignedIn: { ttlHours: 24, autoApprove: true } })).status).toBe(200);
    socket.ws.close();
    // The first request ends, which frees the saved profile.
    fakeNow += 125_000;
    await fetch(`${bridge.url}/api/profiles`, { headers: { Authorization: `Bearer ${ownerToken}` } });
    await new Promise(resolve => setTimeout(resolve, 300));
    handed = 0;
    for (const state of [
      undefined, // The page could not be read.
      { stage: 'browser', origin: '', fields: [] }, // Its site is unknown.
      { stage: 'browser', origin: 'https://elsewhere.example.net', fields: [] },
      { stage: 'credentials', origin, fields: [] },
    ]) {
      let asked = 0;
      inspect = async () => { asked++; if (!state) throw new Error('unreadable'); return state; };
      const request = await agent.create({ agent: 'Agent', title: 'Again', url: `${origin}/login`, ttlSeconds: 120 });
      await expect.poll(() => asked).toBe(1);
      await new Promise(resolve => setTimeout(resolve, 150));
      expect((await agent.get(request.id)).status).toBe('pending');
      expect(handed).toBe(0);
    }
  });
});
