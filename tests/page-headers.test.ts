import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBridge } from '../packages/bridge/src/server';
import { pageSecurityHeaders } from '../packages/shared/src/page-headers';

const ownerToken = 'headers-owner-secret';
const agentToken = 'headers-agent-secret';

describe('the app\'s page headers', () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch(); });
  afterAll(async () => { await browser?.close(); });

  it('are the same on the hosted app as on the bridge\'s copy', () => {
    const config = JSON.parse(readFileSync(resolve('vercel.json'), 'utf8')) as { headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }> };
    const all = config.headers.find(rule => rule.source === '/(.*)')!;
    expect(Object.fromEntries(all.headers.map(header => [header.key, header.value]))).toEqual(pageSecurityHeaders());
  });

  it('turn every HTML and script sink into an error, while the app and its service worker still load', async () => {
    const bridge = await createBridge({ ownerToken, agentToken, port: 0, staticDir: resolve('apps/web/dist'), computerName: 'test-desk' });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const errors: string[] = [];
    const violations: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (/Trusted Type|Content Security Policy/i.test(message.text())) violations.push(message.text()); });
    try {
      const response = await page.goto(bridge.url);
      for (const [name, value] of Object.entries(pageSecurityHeaders())) {
        if (name === 'Content-Security-Policy') expect(response!.headers()['content-security-policy']).toContain(value.split('; connect-src')[0]);
        else expect(response!.headers()[name.toLowerCase()]).toBe(value);
      }
      await page.getByRole('heading', { name: 'Sign in for your agents, from your phone.', exact: true }).waitFor();
      // The app's own worker goes through the one policy there is.
      await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistration())?.active?.scriptURL ?? '')).toBe(`${bridge.url}/sw.js`);
      const sinks = await page.evaluate(async () => {
        const refused = (write: () => void) => { try { write(); return false; } catch (error) { return error instanceof TypeError; } };
        // The worker's own address as a plain string, without the app's policy.
        const worker = await navigator.serviceWorker.register('/sw.js').then(() => false, error => error instanceof TypeError);
        return {
          innerHTML: refused(() => { document.createElement('div').innerHTML = '<img src=x onerror=alert(1)>'; }),
          scriptSrc: refused(() => { document.createElement('script').src = 'https://evil.invalid/x.js'; }),
          documentWrite: refused(() => { document.write('<p>x</p>'); }),
          anotherPolicy: refused(() => { (window as unknown as { trustedTypes: { createPolicy(name: string, rules: object): unknown } }).trustedTypes.createPolicy('other', {}); }),
          anotherWorker: worker,
        };
      });
      expect(sinks).toEqual({ innerHTML: true, scriptSrc: true, documentWrite: true, anotherPolicy: true, anotherWorker: true });
      // Opening the app brought no violation of its own: only the five tried above.
      expect(violations.filter(text => !/evil|onerror|<p>x|other/.test(text))).toEqual([]);
      expect(errors).toEqual([]);
    } finally { await context.close(); await bridge.close(); }
  }, 45_000);
});
