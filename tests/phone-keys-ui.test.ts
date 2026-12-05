import { resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBridge } from '../packages/bridge/src/server';
import { generateE2eeKeyPair } from '../packages/shared/src/e2ee';

const ownerToken = 'phone-keys-owner-secret';
const agentToken = 'phone-keys-agent-secret';
const deviceKey = 'keep-safe.device.v1';
const sessionKey = 'keep-safe.connection.v1';
const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

type Bridge = Awaited<ReturnType<typeof createBridge>>;
async function pairingLink(bridge: Bridge) {
  return (await (await fetch(`${bridge.url}/api/pairing`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: '{}' })).json() as { link: string; code: string });
}
async function pairFromLink(page: Page, bridge: Bridge) {
  await page.goto((await pairingLink(bridge)).link);
  await page.getByRole('heading', { name: 'Paired with test-desk', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByText('Bridge connected', { exact: true }).waitFor();
}
/** What the phone keeps about its encryption key, in each storage area. */
async function storedKeys(page: Page) {
  return page.evaluate(async ([local, session]) => {
    const saved = JSON.parse(localStorage.getItem(local) ?? 'null') as { token?: string; device?: { id: string }; e2ee?: { publicKey: string; privateKey?: unknown } } | null;
    const tab = JSON.parse(sessionStorage.getItem(session) ?? 'null') as { e2ee?: { privateKey?: unknown } } | null;
    const publicKey = saved?.e2ee?.publicKey ?? '';
    const database = await new Promise<IDBDatabase>((done, fail) => { const opened = indexedDB.open('keep-safe-keys'); opened.onsuccess = () => done(opened.result); opened.onerror = () => fail(opened.error); });
    const held = database.objectStoreNames.contains('phone')
      ? await new Promise<unknown>((done, fail) => { const read = database.transaction('phone').objectStore('phone').get(publicKey); read.onsuccess = () => done(read.result); read.onerror = () => fail(read.error); })
      : undefined;
    const signing = database.objectStoreNames.contains('phone')
      ? await new Promise<unknown>((done, fail) => { const read = database.transaction('phone').objectStore('phone').get(`proof:${saved?.device?.id ?? ''}`); read.onsuccess = () => done(read.result); read.onerror = () => fail(read.error); })
      : undefined;
    database.close();
    const key = held instanceof CryptoKey ? held : undefined;
    const proofKey = signing instanceof CryptoKey ? signing : undefined;
    return {
      publicKey,
      inLocalStorage: saved?.e2ee?.privateKey !== undefined,
      inSessionStorage: tab?.e2ee?.privateKey !== undefined,
      inIndexedDb: !!key,
      extractable: key?.extractable,
      exportRefused: key ? await crypto.subtle.exportKey('jwk', key).then(() => false, () => true) : undefined,
      token: saved?.token,
      signingKey: proofKey ? { extractable: proofKey.extractable, exportRefused: await crypto.subtle.exportKey('raw', proofKey).then(() => false, () => true) } : undefined,
    };
  }, [deviceKey, sessionKey]);
}

describe('the phone\'s private encryption key and signing key', () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch(); });
  afterAll(async () => { await browser?.close(); });

  it('is kept where the app can use it but no script can read it out', async () => {
    const bridge = await createBridge({ ownerToken, agentToken, port: 0, staticDir: resolve('apps/web/dist'), computerName: 'test-desk' });
    const context = await browser.newContext(phone);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await pairFromLink(page, bridge);
      const keys = await storedKeys(page);
      expect(keys.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
      expect(keys).toMatchObject({ inLocalStorage: false, inSessionStorage: false, inIndexedDb: true, extractable: false, exportRefused: true });
      // A phone that signs from pairing on keeps a signing key in place of its device key.
      await expect.poll(async () => (await storedKeys(page)).token).toBe('in-key-store');
      expect((await storedKeys(page)).signingKey).toEqual({ extractable: false, exportRefused: true });
      // The handshake after a reload uses the stored key: the computer accepts only that phone.
      await page.reload();
      await page.getByText('Bridge connected', { exact: true }).waitFor();
      expect(errors).toEqual([]);
    } finally { await context.close(); await bridge.close(); }
  }, 60_000);

  it('is moved out of localStorage when an earlier version kept it there, with the device key, and the phone still connects', async () => {
    const bridge = await createBridge({ ownerToken, agentToken, port: 0, staticDir: resolve('apps/web/dist'), computerName: 'test-desk' });
    const context = await browser.newContext(phone);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const keys = await generateE2eeKeyPair();
      const { code } = await pairingLink(bridge);
      const paired = await (await fetch(`${bridge.url}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name: 'Older', e2eePublicKey: keys.publicKey }) })).json() as { token: string; device: Record<string, unknown> };
      const stored = { version: 1, url: bridge.url, token: paired.token, device: paired.device, e2ee: { publicKey: keys.publicKey, privateKey: keys.privateKey, bridgePublicKey: bridge.info.e2eePublicKey } };
      await page.goto(`${bridge.url}/manifest.webmanifest`);
      await page.evaluate(([key, value]) => localStorage.setItem(key, value), [deviceKey, JSON.stringify(stored)]);
      await page.goto(bridge.url);
      await page.getByText('Bridge connected', { exact: true }).waitFor();
      await expect.poll(async () => (await storedKeys(page)).inLocalStorage).toBe(false);
      expect(await storedKeys(page)).toMatchObject({ publicKey: keys.publicKey, inSessionStorage: false, inIndexedDb: true, extractable: false, exportRefused: true });
      // Moving to signed requests rewrote the pairing afterwards, without the key.
      await expect.poll(async () => (JSON.parse(await page.evaluate(key => localStorage.getItem(key)!, deviceKey)) as { proofs?: boolean }).proofs).toBe(true);
      expect((await storedKeys(page)).inLocalStorage).toBe(false);
      // From then on the device key is needed only to sign, so it leaves storage too.
      await expect.poll(async () => (await storedKeys(page)).token).toBe('in-key-store');
      expect((await storedKeys(page)).signingKey).toEqual({ extractable: false, exportRefused: true });
      expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain(paired.token);
      await page.reload();
      await page.getByText('Bridge connected', { exact: true }).waitFor();
      expect(errors).toEqual([]);
    } finally { await context.close(); await bridge.close(); }
  }, 60_000);

  it('says to pair again when the browser lost it, and a fresh code then works', async () => {
    const bridge = await createBridge({ ownerToken, agentToken, port: 0, staticDir: resolve('apps/web/dist'), computerName: 'test-desk' });
    const context = await browser.newContext(phone);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await pairFromLink(page, bridge);
      const before = (await storedKeys(page)).publicKey;
      await page.evaluate(() => new Promise<void>((done, fail) => { const removal = indexedDB.deleteDatabase('keep-safe-keys'); removal.onsuccess = () => done(); removal.onerror = () => fail(removal.error); }));
      await page.reload();
      await page.getByText(/keys are gone/).first().waitFor();
      await pairFromLink(page, bridge);
      const after = await storedKeys(page);
      expect(after.publicKey).not.toBe(before);
      expect(after).toMatchObject({ inLocalStorage: false, inIndexedDb: true, extractable: false });
      expect(errors).toEqual([]);
    } finally { await context.close(); await bridge.close(); }
  }, 60_000);
});
