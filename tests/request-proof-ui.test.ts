import { resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBridge } from '../packages/bridge/src/server';
import { generateE2eeKeyPair } from '../packages/shared/src/e2ee';
import { containsDeviceKey, devicesFile } from './helpers/phone-proof';

const ownerToken = 'proof-ui-owner-secret';
const agentToken = 'proof-ui-agent-secret';
const deviceKey = 'keep-safe.device.v1';
const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

/** Everything the phone puts on the network: request headers and bodies, and socket messages. */
function listen(context: BrowserContext) {
  const wire: string[] = [];
  context.on('request', request => { wire.push(`${request.method()} ${request.url()} ${request.headers().authorization ?? ''} ${request.postData() ?? ''}`); });
  context.on('page', page => page.on('websocket', socket => socket.on('framesent', frame => { wire.push(`socket ${String(frame.payload)}`); })));
  return wire;
}

describe('a phone that signs its requests', () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch(); });
  afterAll(async () => { await browser?.close(); });

  it('never puts its key on the network after pairing, in requests or on its socket', async () => {
    const phones = await devicesFile();
    const bridge = await createBridge({ ownerToken, agentToken, port: 0, staticDir: resolve('apps/web/dist'), computerName: 'test-desk', devicesFile: phones });
    const context = await browser.newContext(phone);
    const wire = listen(context);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      const created = await (await fetch(`${bridge.url}/api/pairing`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: '{}' })).json() as { link: string };
      await page.goto(created.link);
      await page.getByRole('heading', { name: 'Paired with test-desk', exact: true }).waitFor();
      await page.getByRole('button', { name: 'Done', exact: true }).click();
      await page.getByText('Bridge connected', { exact: true }).waitFor();
      // A second window reconnects from storage.
      const again = await context.newPage();
      await again.goto(bridge.url);
      await again.getByText('Bridge connected', { exact: true }).waitFor();
      const saved = JSON.parse(await page.evaluate(key => localStorage.getItem(key)!, deviceKey)) as { proofs?: boolean };
      expect(saved.proofs).toBe(true);
      await expect.poll(() => wire.filter(line => line.includes('KeepSafe-Proof')).length).toBeGreaterThan(1);
      await expect.poll(() => wire.filter(line => line.startsWith('socket ') && line.includes('"proof"')).length).toBeGreaterThan(1);
      expect(await containsDeviceKey(wire.join('\n'), phones)).toBe(false);
      expect(errors).toEqual([]);
    } finally { await context.close(); await bridge.close(); }
  }, 60_000);

  it('moves a phone paired before signing to signed requests once its computer says so, over the encrypted socket', async () => {
    const bridge = await createBridge({ ownerToken, agentToken, port: 0, staticDir: resolve('apps/web/dist'), computerName: 'test-desk' });
    const context = await browser.newContext(phone);
    const wire = listen(context);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      // Paired by a page from before sealing: its key came back in the clear, as it was stored then.
      const keys = await generateE2eeKeyPair();
      const code = (await (await fetch(`${bridge.url}/api/pairing`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: '{}' })).json() as { code: string }).code;
      const paired = await (await fetch(`${bridge.url}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name: 'Older', e2eePublicKey: keys.publicKey }) })).json() as { token: string; device: Record<string, unknown> };
      const stored = { version: 1, url: bridge.url, token: paired.token, device: paired.device, e2ee: { publicKey: keys.publicKey, privateKey: keys.privateKey, bridgePublicKey: bridge.info.e2eePublicKey } };
      await page.goto(`${bridge.url}/manifest.webmanifest`);
      await page.evaluate(([key, value]) => localStorage.setItem(key, value), [deviceKey, JSON.stringify(stored)]);
      await page.goto(bridge.url);
      await page.getByText('Bridge connected', { exact: true }).waitFor();
      await expect.poll(async () => (JSON.parse(await page.evaluate(key => localStorage.getItem(key)!, deviceKey)) as { proofs?: boolean }).proofs).toBe(true);
      const sent = wire.length;
      await page.reload();
      await page.getByText('Bridge connected', { exact: true }).waitFor();
      await expect.poll(() => wire.slice(sent).filter(line => line.includes('KeepSafe-Proof')).length).toBeGreaterThan(0);
      expect(wire.slice(sent).filter(line => line.includes(paired.token)).map(line => line.slice(0, 80))).toEqual([]);
      // The key that once travelled no longer works on its own.
      expect((await fetch(`${bridge.url}/api/requests`, { headers: { Authorization: `Bearer ${paired.token}` } })).status).toBe(426);
      expect(errors).toEqual([]);
    } finally { await context.close(); await bridge.close(); }
  }, 60_000);
});
