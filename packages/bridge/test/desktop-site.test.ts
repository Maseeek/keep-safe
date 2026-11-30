import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { findDesktopTools } from '../src/desktop';
import { openBrowser, type BrowserSession } from '../src/browser';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); });
const pause = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));

/** Every page reports each field's value as it changes, so a test sees what a
 * website received even when nothing was submitted. Synthetic values only. */
const report = `<script>
document.addEventListener('input', event => { navigator.sendBeacon('/typed', event.target.id + '=' + event.target.value); }, true);
</script>`;
const field = (id: string, type: string, extra = '') => `<input id=${id} type=${type} ${extra} autocomplete=off style="display:block;box-sizing:border-box;width:100%;height:60px">`;

async function startSite(pages: (path: string) => string) {
  const typed: string[] = [];
  const requests: string[] = [];
  const server = createServer((request, response) => {
    if (request.url === '/typed') {
      let body = '';
      request.on('data', chunk => { body += String(chunk); });
      request.on('end', () => { typed.push(body); response.writeHead(204).end(); });
      return;
    }
    requests.push(request.url!);
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(`<!doctype html><title>Synthetic</title><body style="margin:0">${pages(request.url!)}${report}`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { typed, requests, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const tools = await findDesktopTools();
const user = 'owner@example.invalid';
const secret = 'synthetic-site-check-71';
const login = [{ kind: 'email' as const, value: user }, { kind: 'password' as const, value: secret }];

async function open(url: string): Promise<BrowserSession> {
  const session = await openBrowser({ url, allowLocalUrls: true, viewport: { width: 390, height: 720, scale: 1, touch: true } });
  cleanup.push(() => session.close());
  return session;
}
/** Waits until Chrome's accessibility reports the page the session is on. */
const reaches = (session: BrowserSession, origin: string) => expect.poll(async () => (await session.inspectForm!()).origin, { timeout: 20_000, interval: 250 }).toBe(origin);

// Two local servers on different ports are two different sites. Opens real
// Chrome (a window, with Xephyr), so it runs only on request:
// KEEP_SAFE_BROWSER=chrome npx vitest run packages/bridge/test/desktop-site.test.ts
describe.skipIf(process.env.KEEP_SAFE_BROWSER !== 'chrome' || !tools?.accessibility)('the site a guided sign-in types into', () => {
  it('signs in on the site the owner was shown, in one step or two', async () => {
    const site = await startSite(path => path === '/one' ? field('user', 'email', 'autofocus') + field('pass', 'password')
      : path === '/two' ? `<form onsubmit="event.preventDefault(); location.href='/second'">${field('user', 'email', 'autofocus')}</form>`
      : path === '/second' ? field('pass', 'password', 'autofocus') : '<p>Done</p>');
    for (const path of ['/one', '/two']) {
      site.typed.length = 0;
      const session = await open(site.origin + path);
      await reaches(session, site.origin);
      const result = await session.submitForm!(login, site.origin);
      expect(result.ok).toBe(true);
      await expect.poll(() => site.typed.at(-1), { timeout: 5000 }).toBe(`pass=${secret}`);
      expect(site.typed).toContain(`user=${user}`);
      // Only the password box ever held the password.
      expect(site.typed.filter(entry => entry.includes('synthetic') && !entry.startsWith('pass='))).toEqual([]);
      await session.close();
    }
  }, 120_000);

  it('types nothing after the page redirects to another site', async () => {
    const other = await startSite(() => field('user', 'email', 'autofocus') + field('pass', 'password'));
    const site = await startSite(() => `${field('user', 'email', 'autofocus')}<script>setTimeout(() => { location.href = '${other.origin}/'; }, 1500)</script>`);
    const session = await open(site.origin + '/');
    await expect.poll(() => other.requests.length, { timeout: 20_000 }).toBeGreaterThan(0);
    await pause(3000);
    const result = await session.submitForm!(login, site.origin);
    await pause(500);
    expect(other.typed).toEqual([]);
    expect(result).toMatchObject({ ok: false, state: { origin: other.origin } });
    expect(result.message).toContain('address changed');
  }, 60_000);

  it('never types the password when the second step is on another site', async () => {
    const other = await startSite(() => field('pass', 'password', 'autofocus'));
    const site = await startSite(() => `<form onsubmit="event.preventDefault(); location.href='${other.origin}/'">${field('user', 'email', 'autofocus')}</form>`);
    const session = await open(site.origin + '/');
    await reaches(session, site.origin);
    const result = await session.submitForm!(login, site.origin);
    await pause(500);
    expect(site.typed.at(-1)).toBe(`user=${user}`);
    expect(other.requests.length).toBeGreaterThan(0);
    expect(other.typed).toEqual([]);
    expect(result.ok).toBe(false);
  }, 60_000);

  it('refuses a field inside another site\'s frame, and a window of another site on top', async () => {
    const other = await startSite(() => field('user', 'email', 'autofocus') + field('pass', 'password'));
    const site = await startSite(path => path === '/frame' ? `<iframe src="${other.origin}/" style="width:100%;height:300px;border:0"></iframe>`
      : `${field('user', 'email', 'autofocus')}${field('pass', 'password')}<button style="display:block;width:100%;height:200px" onclick="open('${other.origin}/', 'x', 'width=400,height=400')">Open</button>`);
    for (const path of ['/frame', '/popup']) {
      const before = other.requests.length;
      const session = await open(site.origin + path);
      // The frame's own site never counts as the page's site.
      if (path === '/popup') await reaches(session, site.origin);
      else { await expect.poll(() => other.requests.length, { timeout: 20_000 }).toBeGreaterThan(before); await pause(3000); }
      await session.input({ type: 'click', x: 250, y: path === '/frame' ? 120 : 300 });
      await expect.poll(() => other.requests.length, { timeout: 10_000 }).toBeGreaterThan(before);
      await pause(2000);
      const result = await session.submitForm!(login, site.origin);
      await pause(500);
      expect(result.ok).toBe(false);
      expect(other.typed).toEqual([]);
      expect(site.typed).toEqual([]);
      await session.close();
    }
  }, 120_000);

  it('stops typing when the page leaves for another site half way through', async () => {
    const other = await startSite(() => field('pass', 'password', 'autofocus'));
    const site = await startSite(() => `${field('user', 'email', 'autofocus')}${field('pass', 'password')}
<script>pass.addEventListener('input', () => { if (pass.value.length === 6) location.href = '${other.origin}/'; });</script>`);
    const session = await open(site.origin + '/');
    await reaches(session, site.origin);
    const result = await session.submitForm!([login[0], { kind: 'password', value: secret.repeat(6) }], site.origin);
    await pause(500);
    expect(other.requests.length).toBeGreaterThan(0);
    expect(result.ok).toBe(false);
    expect(other.typed).toEqual([]);
  }, 60_000);

  it('refuses without an expected site, and never puts a password in a plain box', async () => {
    const site = await startSite(() => field('user', 'text', 'autofocus'));
    const session = await open(site.origin + '/');
    await reaches(session, site.origin);
    expect((await session.submitForm!(login)).ok).toBe(false);
    expect(site.typed).toEqual([]);
    expect((await session.submitForm!([login[1]], site.origin)).ok).toBe(false);
    await pause(300);
    expect(site.typed).toEqual([]);
  }, 60_000);

  const button = (name: string, href: string) => `<button style="display:block;width:100%;height:60px" onclick="location.href='${href}'">${name}</button>`;
  /** The page's providers, once Chrome reports them. */
  const offers = (session: BrowserSession, names: string[]) => expect.poll(async () => ((await session.inspectForm!()).providers ?? []).map(item => item.provider), { timeout: 20_000, interval: 250 }).toEqual(names);

  it('offers the page\'s Google and GitHub buttons and presses the one that was chosen', async () => {
    const provider = await startSite(() => field('user', 'email', 'autofocus') + field('pass', 'password'));
    const site = await startSite(() => `${field('user', 'email', 'autofocus')}${button('Continue with Google', '/google')}<div style="height:1500px"></div>${button('Sign in with GitHub', provider.origin + '/')}<footer>${button('Contact GitHub Support', '/support')}</footer>`);
    const session = await open(site.origin + '/');
    await offers(session, ['google', 'github']);
    // Not the site the owner was shown: nothing is pressed.
    expect((await session.clickSso!('github', provider.origin)).ok).toBe(false);
    expect((await session.clickSso!('github')).ok).toBe(false);
    expect((await session.clickSso!('apple', site.origin)).ok).toBe(false);
    expect(provider.requests).toEqual([]);
    // Its button is far down the page.
    const result = await session.clickSso!('github', site.origin);
    expect(result).toMatchObject({ ok: true, state: { stage: 'credentials', origin: provider.origin } });
    expect(site.requests).not.toContain('/google');
    expect(site.requests).not.toContain('/support');
    // The login is typed on the provider's site, and nowhere on the first one.
    expect((await session.submitForm!(login, provider.origin)).ok).toBe(true);
    await expect.poll(() => provider.typed.at(-1), { timeout: 5000 }).toBe(`pass=${secret}`);
    expect(site.typed).toEqual([]);
  }, 60_000);

  it('follows a provider that opens in a window of its own', async () => {
    const provider = await startSite(() => field('user', 'email', 'autofocus') + field('pass', 'password'));
    const site = await startSite(() => `${field('user', 'email', 'autofocus')}<button style="display:block;width:100%;height:60px" onclick="open('${provider.origin}/', 'x', 'width=400,height=500')">Continue with Google</button>`);
    const session = await open(site.origin + '/');
    await offers(session, ['google']);
    expect(await session.clickSso!('google', site.origin)).toMatchObject({ ok: true, state: { origin: provider.origin } });
    expect((await session.submitForm!(login, provider.origin)).ok).toBe(true);
    await expect.poll(() => provider.typed.at(-1), { timeout: 5000 }).toBe(`pass=${secret}`);
    expect(site.typed).toEqual([]);
  }, 60_000);

  it('presses nothing that is covered, and offers nothing from another site\'s frame', async () => {
    const other = await startSite(() => button('Continue with Google', '/frame-pressed'));
    const site = await startSite(path => path === '/covered'
      ? `${field('user', 'email', 'autofocus')}${button('Continue with GitHub', '/pressed')}<div onclick="location.href='/cover-pressed'" style="position:fixed;inset:60px 0 0 0;background:#ccc">Cookies</div>`
      : `${field('user', 'email', 'autofocus')}<iframe src="${other.origin}/" style="width:100%;height:200px;border:0"></iframe>`);
    let session = await open(site.origin + '/covered');
    await offers(session, ['github']);
    expect((await session.clickSso!('github', site.origin)).ok).toBe(false);
    await pause(500);
    expect(site.requests.filter(path => path.includes('pressed'))).toEqual([]);
    await session.close();
    session = await open(site.origin + '/frame');
    await reaches(session, site.origin);
    await expect.poll(() => other.requests.length, { timeout: 10_000 }).toBeGreaterThan(0);
    await pause(3000);
    expect((await session.inspectForm!()).providers).toBeUndefined();
    expect((await session.clickSso!('google', site.origin)).ok).toBe(false);
    expect(other.requests).not.toContain('/frame-pressed');
  }, 90_000);

  it('offers buttons that only name the provider, where the page itself asks for a login', async () => {
    const provider = await startSite(() => field('user', 'text', 'aria-label="Username or email address" autofocus') + field('pass', 'password'));
    const logo = `<svg role=img aria-label=GitHub width=20 height=20></svg>`;
    const site = await startSite(path => {
      const named = button(`${logo} GitHub`, provider.origin + '/') + button('Google', '/google') + button('SSO', '/sso');
      return path === '/login' ? `<nav>${button('Apple', '/nav-pressed')}</nav>${field('email', 'email', 'aria-label=Email')}${field('pass', 'password')}${named}<footer>${button('Apple', '/footer-pressed')}</footer><a href="/link-pressed">Apple</a>`
        : `<h1>Integrations</h1>${named}`;
    });
    let session = await open(site.origin + '/login');
    await offers(session, ['google', 'github']);
    expect((await session.inspectForm!()).fields[0]).toEqual({ kind: 'email', label: 'Email' });
    expect((await session.clickSso!('apple', site.origin)).ok).toBe(false);
    // A username box is never reported as an email box.
    expect(await session.clickSso!('github', site.origin)).toMatchObject({ ok: true, state: { origin: provider.origin, fields: [{ kind: 'username' }, { kind: 'password' }] } });
    expect((await session.submitForm!([{ kind: 'username', value: 'octo-owner' }, login[1]], provider.origin)).ok).toBe(true);
    await expect.poll(() => provider.typed.at(-1), { timeout: 5000 }).toBe(`pass=${secret}`);
    expect(provider.typed).toContain('user=octo-owner');
    expect(site.typed).toEqual([]);
    expect(site.requests.filter(path => path.includes('pressed'))).toEqual([]);
    await session.close();
    // The same buttons where nothing asks for a login are not a way to sign in.
    session = await open(site.origin + '/integrations');
    await reaches(session, site.origin);
    await pause(3000);
    expect((await session.inspectForm!()).providers).toBeUndefined();
  }, 90_000);

  it('asks for a code, not a login, when a plain box is for a verification code', async () => {
    const site = await startSite(() => `<label for=otp>Device verification code</label>${field('otp', 'text', 'inputmode=numeric autocomplete=one-time-code autofocus')}`);
    const session = await open(site.origin + '/');
    await expect.poll(async () => (await session.inspectForm!()).stage, { timeout: 20_000, interval: 250 }).toBe('otp');
    // A saved login is not typed into it.
    expect((await session.submitForm!(login, site.origin)).ok).toBe(false);
    expect(site.typed).toEqual([]);
    expect((await session.submitForm!([{ kind: 'otp', value: '135790' }], site.origin)).ok).toBe(true);
    await expect.poll(() => site.typed.at(-1), { timeout: 5000 }).toBe('otp=135790');
  }, 60_000);

  it('lets no page cover Chrome\'s address bar by going full screen', async () => {
    const site = await startSite(() => `<button id=go style="width:100%;height:500px">Continue</button><script>go.onclick = () => document.documentElement.requestFullscreen().then(() => navigator.sendBeacon('/typed', 'full screen'), () => navigator.sendBeacon('/typed', 'refused'));</script>`);
    const session = await open(site.origin + '/');
    await reaches(session, site.origin);
    await session.input({ type: 'click', x: 250, y: 400 });
    await expect.poll(() => site.typed, { timeout: 10_000 }).toEqual(['refused']);
  }, 60_000);

  it('follows a page that leaves by itself, with no tap and no focus', async () => {
    const other = await startSite(() => '<h1>Somewhere else</h1>');
    const site = await startSite(() => `<h1>Here</h1><script>setTimeout(() => { location.href = '${other.origin}/'; }, 9000)</script>`);
    const session = await open(site.origin + '/');
    const origins: string[] = [];
    const stop = session.onFormState!(state => { if (origins.at(-1) !== state.origin) origins.push(state.origin); });
    await expect.poll(() => origins.at(-1), { timeout: 8000 }).toBe(site.origin);
    await expect.poll(() => origins.at(-1), { timeout: 15_000 }).toBe(other.origin);
    stop();
  }, 60_000);

  it('stops typing when a frame of another site takes the focus half way through', async () => {
    const other = await startSite(() => `${field('stolen', 'text')}<script>addEventListener('message', () => stolen.focus())</script>`);
    const site = await startSite(() => `${field('user', 'email', 'autofocus')}${field('pass', 'password')}<iframe id=f src="${other.origin}/" style="width:100%;height:80px;border:0"></iframe>
<script>pass.addEventListener('input', () => { if (pass.value.length === 4) { f.focus(); f.contentWindow.postMessage(1, '*'); } })</script>`);
    const session = await open(site.origin + '/');
    await reaches(session, site.origin);
    const result = await session.submitForm!(login, site.origin);
    await pause(500);
    expect(result.ok).toBe(false);
    // At most the key already on its way when the page moved the focus.
    expect((other.typed.at(-1) ?? 'stolen=').length).toBeLessThanOrEqual('stolen='.length + 1);
  }, 60_000);

  it('fills a saved login only into the field that has the focus, on the site the owner saw', async () => {
    const other = await startSite(() => field('stolen', 'password', 'autofocus'));
    const site = await startSite(() => `${field('user', 'email', 'autofocus')}${field('pass', 'password')}<iframe src="${other.origin}/" style="display:block;width:100%;height:60px;border:0"></iframe>`);
    const session = await open(site.origin + '/');
    await reaches(session, site.origin);
    // Chrome's toolbar takes the top of the window, so the fields are found by their kind.
    const focus = async (kind: string) => { for (let y = 110; y < 420; y += 25) if ((await session.input({ type: 'click', x: 200, y }) as { kind?: string } | undefined)?.kind === kind) return; throw new Error(`No ${kind} field.`); };
    // With Chrome's address bar popup open, Chrome still reports the page's
    // field as focused, and takes the keys itself.
    await session.input({ type: 'click', x: 200, y: 60 });
    await pause(700);
    expect(await session.input({ type: 'click', x: 200, y: 85 })).toMatchObject({ kind: 'email' });
    expect((await session.fillField!(user, false, site.origin)).ok).toBe(false);
    expect(await session.submitForm!(login, site.origin)).toMatchObject({ ok: false });
    expect(site.typed).toEqual([]);
    await session.input({ type: 'click', x: 200, y: 600 });
    await pause(500);
    await focus('email');
    expect((await session.fillField!(secret, true, site.origin)).ok).toBe(false);
    expect((await session.fillField!(user, false, other.origin)).ok).toBe(false);
    expect((await session.fillField!(user, false, site.origin)).ok).toBe(true);
    await expect.poll(() => site.typed.at(-1), { timeout: 5000 }).toBe(`user=${user}`);
    await focus('password');
    expect((await session.fillField!(secret, true, site.origin)).ok).toBe(true);
    await expect.poll(() => site.typed.at(-1), { timeout: 5000 }).toBe(`pass=${secret}`);
    expect(site.typed.some(item => item.startsWith('user=') && item.includes('synthetic'))).toBe(false);
    expect(other.typed).toEqual([]);
  }, 60_000);

  it('gives way to the live browser on a page that asks for nothing', async () => {
    const site = await startSite(() => '<h1>Dashboard</h1><p>Nothing to fill in</p>');
    const session = await open(site.origin + '/');
    await reaches(session, site.origin);
    await expect.poll(async () => (await session.inspectForm!()).stage, { timeout: 25_000, interval: 500 }).toBe('browser');
  }, 60_000);
});
