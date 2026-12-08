import { createServer, type IncomingMessage } from 'node:http';
import { resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { openBrowser } from '../packages/bridge/src/browser';
import { createBridge } from '../packages/bridge/src/server';
import { BridgeClient } from '../packages/mcp/src/client';
import { e2eeKeyFingerprint, generateE2eeKeyPair } from '../packages/shared/src/e2ee';
import { startLoginFixture } from './fixtures/login-site';
import { switchToLiveBrowser } from './helpers/live-browser';
import { containsDeviceKey, devicesFile, tokenInStore } from './helpers/phone-proof';

const ownerToken = 'pairing-ui-owner-secret';
const agentToken = 'pairing-ui-agent-secret';
const deviceKey = 'keep-safe.device.v1';
const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

async function start(options: Parameters<typeof createBridge>[0] | object = {}) {
  const bridge = await createBridge({ ownerToken, agentToken, port: 0, staticDir: resolve('apps/web/dist'), computerName: 'test-desk', ...options });
  const invite = async () => {
    const response = await fetch(`${bridge.url}/api/pairing`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: '{}' });
    expect(response.status).toBe(201);
    return (await response.json() as { code: string }).code;
  };
  return { bridge, invite };
}
/** A computer that is not the owner's. It answers what it likes and hears everything it is sent. */
async function stranger(answer: (path: string, body: { device?: { id: string } }, request: IncomingMessage) => unknown) {
  const heard: string[] = [];
  const server = createServer((request, response) => {
    let text = '';
    request.on('data', part => { text += String(part); });
    request.on('end', () => {
      heard.push(`${request.method} ${request.url} ${request.headers.authorization ?? ''} ${text}`);
      response.setHeader('Access-Control-Allow-Origin', '*');
      response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      response.setHeader('Content-Type', 'application/json');
      if (request.method === 'OPTIONS') { response.end(); return; }
      void Promise.resolve(answer(request.url!, JSON.parse(text || '{}') as { device?: { id: string } }, request)).then(value => response.end(JSON.stringify(value ?? {})));
    });
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', socket => { socket.on('message', raw => { heard.push(`socket ${String(raw)}`); }); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return {
    heard, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    async close() { for (const socket of sockets.clients) socket.terminate(); sockets.close(); server.closeAllConnections(); await new Promise(done => server.close(done)); },
  };
}
const deviceOf = (id: string) => { const at = new Date().toISOString(); return { id, name: 'Phone', createdAt: at, lastSeenAt: at, expiresAt: new Date(Date.now() + 86_400_000).toISOString() }; };
const stored = (page: Page) => page.evaluate(key => ({ local: localStorage.getItem(key), session: JSON.stringify({ ...sessionStorage }) }), deviceKey);

describe('pairing and onboarding', () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch(); });
  afterAll(async () => { await browser?.close(); });

  it('pairs a phone straight from a scanned link, without ever holding the owner key', async () => {
    const { bridge, invite } = await start();
    const context = await browser.newContext(phone);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const code = await invite();
      await page.goto(`${bridge.url}/#pair=${code}`);
      await page.getByRole('heading', { name: 'Paired with test-desk', exact: true }).waitFor();
      // The code leaves the address bar before it is used.
      expect(new URL(page.url()).hash).toBe('');
      const saved = await stored(page);
      expect(saved.local).not.toBeNull();
      expect(JSON.stringify(saved)).not.toContain(ownerToken);
      expect(JSON.stringify(saved)).not.toContain(code);
      // It signs its requests from the start, so it keeps a signing key no script can read instead of its key.
      await expect.poll(async () => (JSON.parse((await stored(page)).local!) as { token: string }).token).toBe(tokenInStore);
      await page.getByRole('button', { name: 'Done', exact: true }).click();
      await page.getByText('Bridge connected', { exact: true }).waitFor();

      // A fresh window on the same phone reconnects with the phone's own key.
      const again = await context.newPage();
      await again.goto(bridge.url);
      await again.getByText('Bridge connected', { exact: true }).waitFor();
      // The link is single use.
      const other = await browser.newContext(phone);
      try {
        const second = await other.newPage();
        await second.goto(`${bridge.url}/#pair=${code}`);
        await second.getByRole('heading', { name: 'That code did not work', exact: true }).waitFor();
        expect((await stored(second)).local).toBeNull();
      } finally { await other.close(); }
      expect(errors).toEqual([]);
    } finally { await context.close(); await bridge.close(); }
  });

  it.each([320, 390])('walks a new phone from the welcome screen to a typed code at %ipx', async width => {
    const { bridge, invite } = await start();
    const context = await browser.newContext({ ...phone, viewport: { width, height: 844 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    try {
      await page.goto(bridge.url);
      await page.getByRole('heading', { name: 'Sign in for your agents, from your phone.', exact: true }).waitFor();
      await fits();
      await page.getByRole('button', { name: /Get started/ }).click();
      // The computer step carries the one prompt an agent needs.
      const prompt = page.locator('.prompt-card pre');
      expect(await prompt.innerText()).toContain('npx -y github:Maseeek/keep-safe setup');
      expect(await prompt.innerText()).toContain('Never ask me for passwords in chat.');
      await fits();
      await page.getByRole('button', { name: /I can see the QR code/ }).click();
      const scan = page.getByRole('button', { name: /Scan QR code/ });
      const box = (await scan.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      await fits();

      const field = page.getByLabel('Pairing code or link', { exact: true });
      expect(await field.evaluate(element => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16);
      await field.fill('ZZZZ-9999');
      await page.getByRole('button', { name: 'Pair this phone', exact: true }).click();
      await expect.poll(() => page.getByRole('alert').innerText()).toContain('not valid any more');
      expect((await stored(page)).local).toBeNull();

      const code = await invite();
      await field.fill(`${code.slice(0, 4).toLowerCase()}-${code.slice(4).toLowerCase()}`);
      await page.getByRole('button', { name: 'Pair this phone', exact: true }).click();
      await page.getByRole('heading', { name: 'Paired with test-desk', exact: true }).waitFor();
      await fits();
      await page.getByRole('button', { name: 'Done', exact: true }).click();
      await page.getByText('Bridge connected', { exact: true }).waitFor();
      // The paired computer is named on the Connect tab.
      await page.getByRole('navigation', { name: 'Mobile navigation' }).getByRole('button', { name: 'Devices', exact: true }).click();
      await page.getByRole('heading', { name: 'test-desk', exact: true }).waitFor();
      await fits();
      expect(errors).toEqual([]);
    } finally { await context.close(); await bridge.close(); }
  });

  it('offers the setup prompt and the demo to a visitor on a computer', async () => {
    const { bridge } = await start();
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    try {
      await page.goto(bridge.url);
      await page.getByRole('heading', { level: 1 }).filter({ hasText: 'Your agent hit a login page.' }).waitFor();
      expect(await page.locator('.prompt-card pre').innerText()).toContain('npx -y github:Maseeek/keep-safe setup');
      await page.getByRole('img', { name: 'QR code that opens Keep Safe on your phone' }).waitFor();
      await page.getByRole('button', { name: 'Try the demo', exact: true }).click();
      await page.getByText('Demo mode', { exact: true }).waitFor();
      expect(await page.locator('.demo-banner').innerText()).toContain('Nothing is real.');
      await page.locator('.demo-banner').getByRole('button', { name: /Set up/ }).click();
      await page.getByRole('heading', { level: 1 }).filter({ hasText: 'Your agent hit a login page.' }).waitFor();
    } finally { await context.close(); await bridge.close(); }
  });

  it('shows the pairing QR code on the computer and confirms when the phone has used it', async () => {
    const { bridge, invite } = await start();
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      const code = await invite();
      // The short address a person clicks in a chat: the page asks the bridge for the link.
      await page.goto(`${bridge.url}/#qr=${code}`);
      await page.getByRole('heading', { name: 'Scan with your phone', exact: true }).waitFor();
      await page.getByRole('img', { name: 'Pairing QR code', exact: true }).waitFor();
      // Nothing to type by default: the code and link sit behind one disclosure.
      expect(await page.locator('.desk-code strong').isVisible()).toBe(false);
      await page.getByText('Cannot scan?', { exact: true }).click();
      expect(await page.locator('.desk-code strong').innerText()).toBe(`${code.slice(0, 4)}-${code.slice(4)}`);
      await page.getByRole('button', { name: 'Copy pairing link', exact: true }).waitFor();
      // The page holds no key: it only watches the code it was given.
      expect(await page.content()).not.toContain(ownerToken);
      const claim = await fetch(`${bridge.url}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name: 'Pocket phone' }) });
      expect(claim.status).toBe(201);
      await page.getByRole('heading', { name: 'Pocket phone is paired', exact: true }).waitFor();
      expect(await page.getByRole('img', { name: 'Pairing QR code', exact: true }).count()).toBe(0);

      // The longer form that carries the whole link still works.
      const next = await invite();
      await page.goto(`${bridge.url}/#${new URLSearchParams({ desk: `${bridge.url}/#pair=${next}` })}`);
      await page.getByRole('img', { name: 'Pairing QR code', exact: true }).waitFor();
      // A link that is not a pairing link is ignored rather than drawn as a QR code.
      await page.goto(`${bridge.url}/#${new URLSearchParams({ desk: 'https://example.com/phish' })}`);
      await page.getByRole('heading', { level: 1 }).filter({ hasText: 'Your agent hit a login page.' }).waitFor();
    } finally { await context.close(); await bridge.close(); }
  });

  it('keeps the same phone when it scans again, and follows the computer to a new address', async () => {
    const { bridge, invite } = await start();
    const context = await browser.newContext(phone);
    const page = await context.newPage();
    const devices = async () => (await (await fetch(`${bridge.url}/api/devices`, { headers: { Authorization: `Bearer ${ownerToken}` } })).json() as { devices: { id: string }[] }).devices;
    try {
      await page.goto(`${bridge.url}/#pair=${await invite()}`);
      await page.getByRole('heading', { name: 'Paired with test-desk', exact: true }).waitFor();
      const first = JSON.parse((await stored(page)).local!) as { token: string; url: string; source: string; device: { id: string } };
      expect(first.source).toBe(bridge.info.vapidPublicKey ?? first.source);

      // Scanning a second code on a paired phone re-links it: same key, same entry.
      await page.goto('about:blank');
      await page.goto(`${bridge.url}/#pair=${await invite()}`);
      await page.getByRole('heading', { name: 'Paired with test-desk', exact: true }).waitFor();
      const second = JSON.parse((await stored(page)).local!) as { token: string; device: { id: string } };
      expect(second.token).toBe(first.token);
      expect(second.device.id).toBe(first.device.id);
      expect(await devices()).toHaveLength(1);

      // The computer's address changed while the phone was away. A notification
      // left the new one behind, so the phone finds its way without pairing again.
      const source = 'B' + 'A'.repeat(86);
      const moved = `http://localhost:${new URL(bridge.url).port}`;
      await page.evaluate(async ({ key, record, source }) => {
        const saved = JSON.parse(localStorage.getItem(key)!);
        localStorage.setItem(key, JSON.stringify({ ...saved, url: 'http://127.0.0.1:9', source }));
        sessionStorage.clear();
        await (await caches.open('keep-safe-link-v1')).put('/__keep-safe/link', new Response(JSON.stringify(record)));
      }, { key: deviceKey, source, record: { sourceKey: source, url: moved, at: Date.now() } });
      await page.goto(bridge.url);
      await page.reload();
      await page.getByText('Bridge connected', { exact: true }).waitFor({ timeout: 20_000 });
      const followed = JSON.parse((await stored(page)).local!) as { token: string; url: string };
      expect(followed.url).toBe(moved);
      expect(followed.token).toBe(first.token);
      expect(await devices()).toHaveLength(1);

      // An address from some other computer's notification is ignored.
      await page.evaluate(async ({ key }) => {
        const saved = JSON.parse(localStorage.getItem(key)!);
        localStorage.setItem(key, JSON.stringify({ ...saved, url: 'http://127.0.0.1:9' }));
        sessionStorage.clear();
        await (await caches.open('keep-safe-link-v1')).put('/__keep-safe/link', new Response(JSON.stringify({ sourceKey: 'C' + 'A'.repeat(86), url: 'http://localhost:1', at: Date.now() })));
      }, { key: deviceKey });
      await page.reload();
      await page.getByText('Looking for your computer…', { exact: true }).waitFor({ timeout: 20_000 });
      await page.getByRole('button', { name: /Scan new code/ }).waitFor();
      expect((JSON.parse((await stored(page)).local!) as { url: string }).url).toBe('http://127.0.0.1:9');
    } finally { await context.close(); await bridge.close(); }
  });

  async function pairedPhone(options: object = {}) {
    const { bridge, invite } = await start(options);
    const context = await browser.newContext(phone);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${bridge.url}/#pair=${await invite()}`);
    await page.getByRole('heading', { name: 'Paired with test-desk', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    const { token, device } = JSON.parse((await stored(page)).local!) as { token: string; device: { id: string } };
    const connected = async () => {
      await page.getByText('Bridge connected', { exact: true }).waitFor();
      expect(JSON.parse((await stored(page)).local!)).toMatchObject({ url: bridge.url, token });
    };
    const open = async (link: string) => { await page.goto('about:blank'); await page.goto(link); };
    return { bridge, invite, context, page, token, device, connected, open, errors, async close() { await context.close(); await bridge.close(); } };
  }

  it('never sends a paired phone\'s key to the address in a link, whatever answers there', async () => {
    const test = await pairedPhone();
    // Says the phone is paired with it already, with everything it was sent and a guess at the rest.
    const liar = await stranger((path, body) => path === '/api/pair' ? { relinked: true, device: deviceOf(body.device?.id ?? ''), proof: 'a'.repeat(64), info: { e2eePublicKey: test.bridge.info.e2eePublicKey } } : {});
    // Passes everything on to the real computer, with a real code, and its answer back.
    const between = await stranger(async (path, body, request) => (await fetch(test.bridge.url + path, { method: request.method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json());
    try {
      const asked = ({ heard }: { heard: string[] }) => expect.poll(() => heard.some(line => line.startsWith('POST /api/pair ')), { timeout: 10_000 }).toBe(true);
      const silent = async ({ heard }: { heard: string[] }) => { await test.page.waitForTimeout(1500); expect(heard.filter(line => line.includes(test.token)).map(line => line.replace(test.token, '(this phone\'s key)').slice(0, 60))).toEqual([]); };
      await test.open(`${test.bridge.url}/#pair=AAAAAAAA&bridge=${encodeURIComponent(liar.url)}`);
      await asked(liar); await silent(liar);
      await test.page.getByText('That link is not from the computer this phone is paired with', { exact: false }).waitFor();
      await test.connected();
      await test.open(`${test.bridge.url}/#pair=${await test.invite()}&bridge=${encodeURIComponent(between.url)}`);
      await asked(between); await silent(between);
      await test.page.getByRole('heading', { name: 'Switch to another computer?', exact: true }).waitFor();
      await test.page.getByRole('button', { name: 'Keep my computer', exact: true }).click();
      await test.connected();
      await silent(between);
      expect(test.errors).toEqual([]);
    } finally { await test.close(); await liar.close(); await between.close(); }
  }, 60_000);

  it('pairs a phone that lost its encryption key afresh, at a new address of its own computer, without asking to switch', async () => {
    const test = await pairedPhone();
    try {
      // The phone keeps its key but has lost the record of its encryption key.
      // Changed away from the app, which would write its record back.
      await test.page.goto(`${test.bridge.url}/api/health`);
      await test.page.evaluate(key => { const saved = JSON.parse(localStorage.getItem(key)!); delete saved.e2ee; localStorage.setItem(key, JSON.stringify(saved)); sessionStorage.clear(); }, deviceKey);
      const moved = test.bridge.url.replace('127.0.0.1', 'localhost');
      await test.open(`${test.bridge.url}/#pair=${await test.invite()}&bridge=${encodeURIComponent(moved)}`);
      await expect.poll(async () => (JSON.parse((await stored(test.page)).local ?? '{}') as { url?: string }).url, { timeout: 15_000 }).toBe(moved);
      // Its old key signed the answer, so this is its own computer, not another one.
      expect(await test.page.getByRole('heading', { name: 'Switch to another computer?', exact: true }).count()).toBe(0);
      const saved = JSON.parse((await stored(test.page)).local!) as { device: { id: string }; e2ee?: unknown };
      expect(saved.e2ee).toBeDefined();
      const listed = await (await fetch(`${test.bridge.url}/api/devices`, { headers: { Authorization: `Bearer ${ownerToken}` } })).json() as { devices: Array<{ id: string }> };
      expect(listed.devices.map(device => device.id)).toEqual([saved.device.id]);
      expect(saved.device.id).not.toBe(test.device.id);
      expect(test.errors).toEqual([]);
    } finally { await test.close(); }
  }, 60_000);

  it('keeps only the computer key its link names, and only a phone key sealed to this phone', async () => {
    const phones = await devicesFile();
    const { bridge } = await start({ devicesFile: phones });
    const created = async () => {
      const response = await fetch(`${bridge.url}/api/pairing`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: '{}' });
      const { code, link } = await response.json() as { code: string; link: string };
      return { code, key: new URLSearchParams(new URL(link).hash.slice(1)).get('key')! };
    };
    const relay = async (path: string, body: object, request?: IncomingMessage) => (await fetch(bridge.url + path, request?.method === 'GET'
      ? { headers: { Authorization: request.headers.authorization ?? '' } }
      : { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: request?.headers.authorization ?? '' }, body: JSON.stringify(body) })).json() as Promise<Record<string, any>>;
    const impostor = await generateE2eeKeyPair();
    const answers: Array<Record<string, any>> = [];
    // Passes the real code on and the real answer back, with its own key in place of the computer's.
    const swapsKey = await stranger(async (path, body) => path === '/api/pair' ? { ...await relay(path, body), info: { ...bridge.info, e2eePublicKey: impostor.publicKey } } : {});
    // Asks for the phone key in the clear, as a bridge from before sealing would send it.
    const unseals = await stranger(async (path, body) => { const { sealed: _, ...rest } = body as Record<string, unknown>; return path === '/api/pair' ? relay(path, rest) : {}; });
    // Passes everything on unchanged, and keeps a copy of each answer.
    const honest = await stranger(async (path, body, request) => { const answer = await relay(path, body, request); answers.push(answer); return answer; });
    const context = await browser.newContext(phone);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const { key } = await created();
      expect(key).toBe(await e2eeKeyFingerprint(bridge.info.e2eePublicKey!));
      for (const between of [swapsKey, unseals]) {
        const { code } = await created();
        await page.goto('about:blank');
        await page.goto(`${bridge.url}/#pair=${code}&bridge=${encodeURIComponent(between.url)}&key=${key}`);
        await page.getByRole('heading', { name: 'That code did not work', exact: true }).waitFor();
        await page.getByRole('alert').filter({ hasText: 'nothing was saved' }).waitFor();
        expect((await stored(page)).local).toBeNull();
      }
      const { code } = await created();
      await page.goto('about:blank');
      await page.goto(`${bridge.url}/#pair=${code}&bridge=${encodeURIComponent(honest.url)}&key=${key}`);
      await page.getByRole('heading', { name: 'Paired with test-desk', exact: true }).waitFor();
      const saved = JSON.parse((await stored(page)).local!) as { token: string; e2ee: { bridgePublicKey: string } };
      expect(saved.e2ee.bridgePublicKey).toBe(bridge.info.e2eePublicKey);
      // The phone's key crossed the network only encrypted to the phone.
      const pairing = answers.find(answer => answer.device)!;
      expect(pairing.token).toBeUndefined();
      expect(pairing.sealedToken).toBeDefined();
      expect(await containsDeviceKey(JSON.stringify(answers), phones)).toBe(false);
      // The phone keeps no copy either, only a signing key no script can read.
      await expect.poll(async () => containsDeviceKey(JSON.stringify(await stored(page)), phones)).toBe(false);
      expect(errors).toEqual([]);
    } finally { await context.close(); await bridge.close(); await swapsKey.close(); await unseals.close(); await honest.close(); }
  }, 60_000);

  it('asks before a link moves a paired phone to another computer, and keeps or switches as told', async () => {
    const test = await pairedPhone();
    const other = await start({ computerName: 'other-desk', extraOrigins: [test.bridge.url], ownerToken: 'other-owner-secret', agentToken: 'other-agent-secret' });
    const otherCall = async (path: string, body?: unknown) => (await fetch(other.bridge.url + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer other-owner-secret', 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })).json() as Promise<{ code: string; devices: unknown[] }>;
    const link = async () => `${test.bridge.url}/#pair=${(await otherCall('/api/pairing', {})).code}&bridge=${encodeURIComponent(other.bridge.url)}`;
    const ask = test.page.getByRole('heading', { name: 'Switch to another computer?', exact: true });
    try {
      await test.open(await link());
      await ask.waitFor();
      const text = await test.page.locator('.welcome').innerText();
      expect(text).toContain(new URL(other.bridge.url).host);
      expect(text).toContain(new URL(test.bridge.url).host);
      expect(await test.page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
      await test.page.getByRole('button', { name: 'Keep my computer', exact: true }).click();
      await test.connected();
      // The key the other computer made is given back.
      await expect.poll(async () => (await otherCall('/api/devices')).devices.length).toBe(0);

      // An owner link holds another computer's own key, and would switch this tab without a word.
      await test.open(`${test.bridge.url}/#${new URLSearchParams({ bridge: other.bridge.url, token: 'other-owner-secret' })}`);
      await ask.waitFor();
      expect(new URL(test.page.url()).hash).toBe('');
      await test.page.getByRole('button', { name: 'Keep my computer', exact: true }).click();
      await test.connected();
      expect(JSON.stringify(await stored(test.page))).not.toContain('other-owner-secret');

      await test.open(await link());
      await ask.waitFor();
      await test.page.getByRole('button', { name: 'Switch computer', exact: true }).click();
      await test.page.getByRole('heading', { name: 'Paired with other-desk', exact: true }).waitFor();
      expect(JSON.parse((await stored(test.page)).local!).url).toBe(other.bridge.url);
      expect((await otherCall('/api/devices')).devices).toHaveLength(1);
      expect(test.errors).toEqual([]);
    } finally { await test.close(); await other.bridge.close(); }
  }, 60_000);

  it('keeps a phone paired when it opens a link that is used up, damaged or leads nowhere', async () => {
    const test = await pairedPhone();
    try {
      for (const [link, message] of [
        [`${test.bridge.url}/#pair=ZZZZ9999`, 'not valid any more'],
        [`${test.bridge.url}/#pair=ZZZZ9999&bridge=${encodeURIComponent('http://127.0.0.1:9')}`, 'Could not reach your computer'],
        [`${test.bridge.url}/#pair=damaged-link`, 'That pairing link is not valid'],
      ]) {
        await test.open(link);
        const notice = test.page.locator('.pairing-expired-notice');
        await notice.filter({ hasText: message }).waitFor();
        expect(await notice.innerText()).toContain('still paired with your computer');
        await test.connected();
      }
      expect(test.errors).toEqual([]);
    } finally { await test.close(); }
  }, 60_000);

  it('uses a pairing link that is opened while the app is already open, and during the demo', async () => {
    const { bridge, invite } = await start();
    const context = await browser.newContext(phone);
    const page = await context.newPage();
    try {
      // As a scan does where the app is installed: only the part after the # changes.
      await page.goto(bridge.url);
      await page.getByRole('heading', { name: 'Sign in for your agents, from your phone.', exact: true }).waitFor();
      await page.goto(`${bridge.url}/#pair=${await invite()}`);
      await page.getByRole('heading', { name: 'Paired with test-desk', exact: true }).waitFor();
      expect(new URL(page.url()).hash).toBe('');

      const trying = await browser.newContext(phone);
      try {
        const second = await trying.newPage();
        await second.goto(bridge.url);
        await second.getByRole('button', { name: 'Try the demo first', exact: true }).click();
        await second.getByText('Demo mode', { exact: true }).waitFor();
        await second.goto(`${bridge.url}/#pair=${await invite()}`);
        await second.getByRole('heading', { name: 'Paired with test-desk', exact: true }).waitFor();
        await second.getByRole('button', { name: 'Done', exact: true }).click();
        await second.getByText('Bridge connected', { exact: true }).waitFor();
      } finally { await trying.close(); }
    } finally { await context.close(); await bridge.close(); }
  }, 60_000);

  it('keeps the QR page waiting while the bridge is too busy to answer', async () => {
    const { bridge, invite } = await start();
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    let busy = 0;
    try {
      const code = await invite();
      await page.goto(`${bridge.url}/#qr=${code}`);
      await page.getByRole('img', { name: 'Pairing QR code', exact: true }).waitFor();
      await page.route('**/api/pair/status', route => ++busy <= 2 ? route.fulfill({ status: 429, contentType: 'application/json', body: '{"error":"Too many requests. Try again shortly."}' }) : route.continue());
      await expect.poll(() => busy, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
      expect(await page.getByRole('img', { name: 'Pairing QR code', exact: true }).count()).toBe(1);
      await fetch(`${bridge.url}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name: 'Pocket phone' }) });
      await page.getByRole('heading', { name: 'Pocket phone is paired', exact: true }).waitFor();
    } finally { await context.close(); await bridge.close(); }
  }, 60_000);

  it('does not take the first computer\'s encryption key along to one that has none', async () => {
    const test = await pairedPhone();
    const other = await start({ computerName: 'other-desk', extraOrigins: [test.bridge.url], ownerToken: 'other-owner-secret', agentToken: 'other-agent-secret' });
    try {
      expect(JSON.parse((await stored(test.page)).local!).e2ee).toBeDefined();
      const code = (await (await fetch(`${other.bridge.url}/api/pairing`, { method: 'POST', headers: { Authorization: 'Bearer other-owner-secret', 'Content-Type': 'application/json' }, body: '{}' })).json() as { code: string }).code;
      // A bridge from before encryption: it keeps no key of the phone's and gives none of its own.
      await test.page.route(`${other.bridge.url}/api/pair`, async route => {
        if (route.request().method() !== 'POST') { await route.continue(); return; }
        const sent = JSON.parse(route.request().postData()!) as Record<string, unknown>;
        delete sent.e2eePublicKey;
        const response = await route.fetch({ postData: JSON.stringify(sent) });
        const body = await response.json() as { info: Record<string, unknown> };
        delete body.info.e2eePublicKey;
        await route.fulfill({ response, json: body });
      });
      await test.open(`${test.bridge.url}/#pair=${code}&bridge=${encodeURIComponent(other.bridge.url)}`);
      const change = test.page.getByRole('button', { name: 'Switch computer', exact: true });
      const paired = test.page.getByRole('heading', { name: 'Paired with other-desk', exact: true });
      await expect.poll(async () => await change.count() + await paired.count(), { timeout: 10_000 }).toBeGreaterThan(0);
      if (await change.count()) await change.click();
      await paired.waitFor();
      expect(JSON.parse((await stored(test.page)).local!).e2ee).toBeUndefined();
      await test.page.getByRole('button', { name: 'Done', exact: true }).click();
      await test.page.getByText('Bridge connected', { exact: true }).waitFor();
    } finally { await test.close(); await other.bridge.close(); }
  }, 60_000);

  it('opens a pairing link for an app the computer serves itself instead of rejecting it', async () => {
    const { bridge } = await start();
    const context = await browser.newContext(phone);
    const page = await context.newPage();
    try {
      await page.route('http://100.100.100.100:4318/**', route => route.fulfill({ contentType: 'text/html', body: '<h1>App on the computer</h1>' }));
      await page.goto(bridge.url);
      await page.getByRole('button', { name: /Get started/ }).click();
      await page.getByRole('button', { name: /I can see the QR code/ }).click();
      await page.getByLabel('Pairing code or link', { exact: true }).fill('http://100.100.100.100:4318/#pair=ABCD2345');
      await page.getByRole('button', { name: 'Pair this phone', exact: true }).click();
      await page.getByRole('heading', { name: 'App on the computer', exact: true }).waitFor();
      // Anything else is refused with a plain message, and nothing is opened.
      await page.goto(bridge.url);
      await page.getByRole('button', { name: /Get started/ }).click();
      await page.getByRole('button', { name: /I can see the QR code/ }).click();
      await page.getByLabel('Pairing code or link', { exact: true }).fill('https://example.com/#token=abc');
      await page.getByRole('button', { name: 'Pair this phone', exact: true }).click();
      await page.getByRole('alert').filter({ hasText: 'That is not a Keep Safe pairing code.' }).waitFor();
      expect(new URL(page.url()).origin).toBe(bridge.url);
    } finally { await context.close(); await bridge.close(); }
  });

  it('fits the website to the phone and types into it live with the phone keyboard', async () => {
    const fixture = await startLoginFixture();
    const openedViewports: Array<unknown> = [];
    const resizes: Array<unknown> = [];
    const receivedInputs: Array<{ type: string; text?: string; key?: string }> = [];
    const { bridge, invite } = await start({
      allowLocalUrls: true,
      browserFactory: async input => {
        openedViewports.push(input.viewport);
        const session = await openBrowser(input);
        return {
          ...session,
          resize: session.resize ? async next => { resizes.push(next); return session.resize!(next); } : undefined,
          input: async msg => {
            receivedInputs.push({ type: msg.type, ...(typeof msg.text === 'string' ? { text: msg.text } : {}), ...(typeof msg.key === 'string' ? { key: msg.key } : {}) });
            return session.input(msg);
          },
        };
      },
    });
    const client = new BridgeClient({ url: bridge.url, token: agentToken });
    const context = await browser.newContext(phone);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const wireSent: string[] = [];
    page.on('websocket', socket => socket.on('framesent', frame => { wireSent.push(String(frame.payload)); }));
    try {
      const request = await client.create({ agent: 'Live typing fixture', title: 'Sign in to test workspace', url: fixture.origin + '/login', ttlSeconds: 120 });
      await page.goto(`${bridge.url}/#pair=${await invite()}`);
      await page.getByRole('button', { name: 'Done', exact: true }).click();
      await page.getByRole('button', { name: /Live typing fixture/ }).click();
      await page.getByRole('button', { name: 'Approve & open', exact: true }).click();
      await switchToLiveBrowser(page);
      const image = page.locator('.remote-screen img');
      await image.waitFor();
      // The remote page is laid out for this screen: full width, sharp, and using nearly all of the height.
      const measure = () => image.evaluate(element => { const img = element as HTMLImageElement; const box = img.getBoundingClientRect(); return { width: Number(img.getAttribute('width')), height: Number(img.getAttribute('height')), natural: img.naturalWidth, shownWidth: Math.round(box.width), shownHeight: Math.round(box.height) }; });
      await expect.poll(async () => (await measure()).shownWidth).toBe(390);
      const size = await measure();
      expect(size.width).toBe(390);
      expect(size.natural).toBe(780);
      expect(size.height).toBeGreaterThan(520);
      expect(size.shownHeight).toBe(size.height);
      // Sized once, before the browser opened: no second layout of the website.
      expect(resizes).toEqual([]);
      expect(openedViewports[0]).toMatchObject({ width: 390, scale: 2, touch: true });
      // The tab bar gives its space to the page during a live session.
      expect(await page.getByRole('navigation', { name: 'Mobile navigation' }).isVisible()).toBe(false);

      // Find the email field on an identical page, then tap the same spot in the live image.
      const twin = await browser.newPage({ viewport: { width: size.width, height: size.height } });
      await twin.goto(fixture.origin + '/login');
      const email = (await twin.locator('#email').boundingBox())!;
      await twin.close();
      const box = (await image.boundingBox())!;
      await page.touchscreen.tap(box.x + email.x + email.width / 2, box.y + email.y + email.height / 2);
      // The tap focused a text field, so the phone's keyboard opens by itself. Where
      // the browser can open it on request, the target already took focus during
      // the tap, with the keyboard held down until the bridge named the field.
      const capture = page.getByLabel('Type into the remote page', { exact: true });
      await page.getByRole('button', { name: 'Hide keyboard', exact: true }).waitFor();
      expect(await capture.evaluate(element => document.activeElement === element)).toBe(true);
      expect(await capture.getAttribute('type')).toBe('password');
      expect(await capture.getAttribute('inputmode')).toBe('email');
      await page.keyboard.type('fixture@example.invalid');
      await page.keyboard.press('Tab');
      await page.keyboard.type('synthetic-test-onlyX');
      await page.keyboard.press('Backspace');
      // Nothing typed stays on the phone: only a one-character placeholder remains.
      expect((await capture.inputValue()).length).toBe(1);
      expect(await page.locator('body').innerText()).not.toContain('synthetic-test-only');
      await page.keyboard.press('Enter');
      await expect.poll(() => fixture.loginCount, { timeout: 10000 }).toBe(1);
      const typed = receivedInputs.filter(item => item.type === 'text').map(item => item.text ?? '').join('');
      expect(typed).toBe('fixture@example.invalidsynthetic-test-onlyX');
      expect(receivedInputs.filter(item => item.type === 'key' && item.key === 'Backspace').length).toBe(1);
      // E2EE (#18): every post-auth message on the WebSocket wire is encrypted; no credentials appear in plaintext.
      const allWire = wireSent.join('\n');
      expect(allWire).toContain('"type":"enc"');
      expect(allWire).not.toContain('synthetic-test-only');
      expect(allWire).not.toContain('fixture@example.invalid');
      expect(allWire).not.toContain('"type":"watch"');

      // Full screen is a toggle on the live view.
      const full = page.getByRole('button', { name: 'Full screen', exact: true });
      await full.click();
      await page.getByRole('button', { name: 'Exit full screen', exact: true }).click();
      expect(await full.getAttribute('aria-pressed')).toBe('false');

      await page.getByRole('button', { name: /Done, hand back/ }).click();
      await expect.poll(async () => (await client.get(request.id)).status).toBe('completed');
      const result = await client.get(request.id);
      const agent = await chromium.connectOverCDP(result.browser!.cdpUrl);
      try {
        const account = agent.contexts().flatMap(item => item.pages()).find(item => item.url() === fixture.origin + '/account');
        expect(account).toBeDefined();
        await account!.reload();
        expect(await account!.getByRole('heading').textContent()).toBe('Signed in successfully');
      } finally { await agent.close(); }
      expect(errors).toEqual([]);
    } finally { await context.close(); await bridge.close(); await fixture.close(); }
  }, 60000);
});
