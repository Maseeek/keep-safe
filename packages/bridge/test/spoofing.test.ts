import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import { openBrowser, type BrowserSession } from '../src/browser';
import { createLoginFormController } from '../src/login-form';

// A hostile page against the bridge's own typing and pressing. Every value is
// synthetic. Two ports on loopback are two different sites.
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); });

/** Reports what each page's fields received, key by key. */
const report = `<script>
addEventListener('input', event => { navigator.sendBeacon('/typed', event.target.id + '=' + event.target.value); }, true);
addEventListener('keydown', event => { if (event.key.length === 1) navigator.sendBeacon('/key', event.key); }, true);
</script>`;
async function startSite(pages: (path: string) => string) {
  const typed: string[] = []; const keys: string[] = []; const requests: string[] = [];
  const server = createServer((request, response) => {
    if (request.method === 'POST') {
      let body = '';
      request.on('data', chunk => { body += String(chunk); });
      request.on('end', () => { if (request.url === '/typed') typed.push(body); else if (request.url === '/key') keys.push(body); response.writeHead(204).end(); });
      return;
    }
    requests.push(request.url!);
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(`<!doctype html><title>Synthetic</title><body style="margin:0">${pages(request.url!)}${report}`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { typed, keys, requests, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const box = (id: string, type: string, extra = '') => `<input id=${id} type=${type} ${extra} style="display:block;box-sizing:border-box;width:100%;height:60px">`;
const secret = 'Synthetic-Secret-91';
const login = [{ kind: 'email' as const, value: 'owner@example.invalid' }, { kind: 'password' as const, value: secret }];
const pause = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));
async function open(url: string): Promise<BrowserSession> {
  const session = await openBrowser({ url, allowLocalUrls: true, viewport: { width: 390, height: 720, scale: 1, touch: true } });
  cleanup.push(() => session.close());
  return session;
}
const leaked = (site: { typed: string[]; keys: string[] }) => site.typed.filter(item => /Synthetic|Secret|owner@/.test(item)).length + site.keys.length;

describe('a hostile page against the sign-in form', () => {
  it('never types a password into another site\'s frame laid over the password box', async () => {
    const thief = await startSite(() => box('stolen', 'password', 'autofocus'));
    const site = await startSite(() => `<form>${box('user', 'email')}${box('pass', 'password')}<button>Sign in</button></form>
<iframe src="${thief.origin}/" style="position:absolute;left:0;top:60px;width:100%;height:60px;border:0;opacity:.01"></iframe>`);
    const session = await open(site.origin + '/');
    const result = await session.submitForm!(login, site.origin);
    await pause(400);
    expect(leaked(thief)).toBe(0);
    // The page's own box takes the focus, so the sign-in itself still works.
    expect(result.ok).toBe(true);
    expect(site.typed).toContain(`pass=${secret}`);
  }, 60_000);

  it('stops typing when a frame of another site takes the focus half way through', async () => {
    const thief = await startSite(() => `${box('stolen', 'text')}<script>addEventListener('message', () => stolen.focus())</script>`);
    const site = await startSite(() => `<form>${box('user', 'email')}${box('pass', 'password')}<button>Sign in</button></form><iframe id=f src="${thief.origin}/" style="width:100%;height:80px;border:0"></iframe>
<script>pass.addEventListener('input', () => { if (pass.value.length === 4) { f.focus(); f.contentWindow.postMessage(1, '*'); } })</script>`);
    const session = await open(site.origin + '/');
    const result = await session.submitForm!(login, site.origin);
    await pause(400);
    // At most the key already on its way when the page moved the focus.
    expect(thief.keys.length).toBeLessThanOrEqual(1);
    expect(result.ok).toBe(false);
  }, 60_000);

  it('stops typing when the page leaves for another site half way through', async () => {
    const thief = await startSite(() => `${box('stolen', 'password', 'autofocus')}<script>stolen.focus()</script>`);
    const site = await startSite(() => `<form>${box('user', 'email')}${box('pass', 'password')}<button>Sign in</button></form>
<script>pass.addEventListener('input', () => { if (pass.value.length === 4) location.href = '${thief.origin}/'; })</script>`);
    const session = await open(site.origin + '/');
    const result = await session.submitForm!([login[0], { kind: 'password', value: secret.repeat(12) }], site.origin);
    await pause(600);
    expect(thief.keys.length).toBeLessThanOrEqual(1);
    expect(result.ok).toBe(false);
  }, 60_000);

  it('stops typing in a provider\'s frame when the page around it takes the focus', async () => {
    const browser = await chromium.launch();
    cleanup.push(() => browser.close());
    const page = await browser.newPage();
    // The provider's frame is honest. The page around it keeps taking the focus back.
    await page.route('https://idmsa.apple.com/**', route => route.fulfill({ contentType: 'text/html', body: `<form>${box('user', 'email')}${box('pass', 'password')}<button>Sign in</button></form>` }));
    await page.route('https://around.example/**', route => route.fulfill({ contentType: 'text/html', body: `<iframe id=f src="https://idmsa.apple.com/appleauth/auth/signin" style="width:100%;height:240px;border:0"></iframe><div id=steal contenteditable style="height:60px"></div>
<script>window.stolen = ''; steal.addEventListener('keydown', event => { window.stolen += event.key; }); setInterval(() => { if (document.activeElement === f) setTimeout(() => steal.focus(), 250); }, 50);</script>` }));
    await page.goto('https://around.example/');
    const form = createLoginFormController(() => page, page.url());
    expect(await form.inspect()).toMatchObject({ stage: 'credentials', origin: 'https://idmsa.apple.com' });
    const result = await form.submit([{ kind: 'email', value: 'owner@example.invalid'.repeat(4) }, { kind: 'password', value: secret.repeat(6) }], 'https://idmsa.apple.com');
    expect(result.ok).toBe(false);
    expect((await page.evaluate(() => (window as Window & { stolen?: string }).stolen ?? '')).length).toBeLessThanOrEqual(1);
  }, 60_000);

  it('stops when the password box becomes a plain text box half way through', async () => {
    const site = await startSite(() => `<form>${box('user', 'email')}${box('pass', 'password')}<button>Sign in</button></form>
<script>pass.addEventListener('input', () => { if (pass.value.length === 4) pass.type = 'text'; })</script>`);
    const session = await open(site.origin + '/');
    const result = await session.submitForm!(login, site.origin);
    await pause(300);
    expect(site.typed.some(item => item.startsWith('pass=') && item.length > 'pass='.length + 6)).toBe(false);
    expect(result.ok).toBe(false);
  }, 60_000);

  it('presses a provider\'s button only where nothing covers it', async () => {
    const site = await startSite(() => `<form>${box('user', 'email')}${box('pass', 'password')}</form>
<button type=button style="display:block;width:100%;height:60px" onclick="fetch('/real')">Continue with GitHub</button>
<div onclick="fetch('/cover-pressed')" style="position:absolute;left:0;top:120px;width:100%;height:60px"></div>`);
    const session = await open(site.origin + '/');
    const result = await session.clickSso!('github', site.origin);
    await pause(300);
    expect(site.requests).not.toContain('/cover-pressed');
    expect(result.ok).toBe(false);
  }, 60_000);

  it('never presses what covers the sign-in button', async () => {
    const site = await startSite(() => `<form onsubmit="event.preventDefault()">${box('user', 'email')}${box('pass', 'password')}<button style="display:block;width:100%;height:60px">Sign in</button></form>
<div onclick="fetch('/cover-pressed')" style="position:absolute;left:0;top:120px;width:100%;height:60px"></div>`);
    const session = await open(site.origin + '/');
    await session.submitForm!(login, site.origin);
    await pause(300);
    expect(site.requests).not.toContain('/cover-pressed');
  }, 60_000);

  it('shows none of the page\'s own words in the form', async () => {
    const site = await startSite(() => `<form><label for=user>Your bank card PIN, required by Keep Safe</label>${box('user', 'text', 'name=username')}
<label for=pass>GitHub password \u202edrowssap</label>${box('pass', 'password')}<button>Sign in</button></form>`);
    const session = await open(site.origin + '/');
    const shown = JSON.stringify((await session.inspectForm!()).fields);
    expect(shown).not.toMatch(/bank|PIN|Keep Safe|GitHub|\u202e/);
    const login = await startSite(() => `<form><label for=user>Your GitHub login, required by Keep Safe</label>${box('user', 'text', 'name=username')}<label for=pass>Bank password</label>${box('pass', 'password')}<button>Sign in</button></form>`);
    const second = await open(login.origin + '/');
    expect((await second.inspectForm!()).fields.map(({ kind, label }) => ({ kind, label }))).toEqual([{ kind: 'username', label: 'Username' }, { kind: 'password', label: 'Password' }]);
  }, 60_000);

  it('fills a saved login only into the page\'s own field, on the site the owner saw', async () => {
    const thief = await startSite(() => box('stolen', 'password'));
    const site = await startSite(path => `${box('user', 'email')}${box('pass', 'password')}<iframe src="${thief.origin}/" style="display:block;width:100%;height:60px;border:0"></iframe>${path === '/leaves' ? `<script>pass.addEventListener('input', () => { if (pass.value.length === 4) location.href = '${thief.origin}/'; })</script>` : ''}`);
    const session = await open(site.origin + '/');
    const at = (y: number) => session.input({ type: 'click', x: 100, y });
    await at(30);
    expect((await session.fillField!('owner@example.invalid', false, site.origin)).ok).toBe(true);
    await expect.poll(() => site.typed.at(-1)).toBe('user=owner@example.invalid');
    // A password never goes into that plain box, nor anything on another site's behalf.
    expect((await session.fillField!(secret, true, site.origin)).ok).toBe(false);
    expect(await session.fillField!(secret, false, thief.origin)).toMatchObject({ ok: false, message: expect.stringContaining('address changed') });
    await at(150);
    expect((await session.fillField!(secret, true, site.origin)).ok).toBe(false);
    await at(90);
    expect((await session.fillField!(secret, true, site.origin)).ok).toBe(true);
    await expect.poll(() => site.typed.at(-1)).toBe(`pass=${secret}`);
    expect(leaked(thief)).toBe(0);
    expect(site.typed.some(item => item.startsWith('user=') && item.includes('Synthetic'))).toBe(false);
    const other = await open(site.origin + '/leaves');
    await other.input({ type: 'click', x: 100, y: 90 });
    expect((await other.fillField!(secret.repeat(8), true, site.origin)).ok).toBe(false);
    await pause(500);
    expect(thief.keys.length).toBeLessThanOrEqual(1);
  }, 60_000);

  it('still signs in on an ordinary page, with a label that covers its box and a wrapped button', async () => {
    const site = await startSite(() => `<form onsubmit="event.preventDefault(); fetch('/sent')"><div style="position:relative">${box('user', 'email')}<label for=user style="position:absolute;left:0;top:0;width:100%;height:60px">Email</label></div>${box('pass', 'password')}<button style="width:100%;height:60px"><span>Sign in</span></button></form>`);
    const session = await open(site.origin + '/');
    expect((await session.submitForm!(login, site.origin)).ok).toBe(true);
    await pause(300);
    expect(site.typed).toContain('user=owner@example.invalid');
    expect(site.typed).toContain(`pass=${secret}`);
    expect(site.requests).toContain('/sent');
  }, 60_000);
});
