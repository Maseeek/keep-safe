import { resolve } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBridge } from '../packages/bridge/src/server';
import type { BrowserSession } from '../packages/bridge/src/browser';
import { BridgeClient } from '../packages/mcp/src/client';
import type { FormState } from '../packages/shared/src/protocol';

// What the phone shows and sends for a Chrome window, whose site the bridge
// reads separately from the picture. The browser is a stand-in.
const image = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
const requested = 'https://accounts.example.com';
const elsewhere = 'https://accounts.example.net';
const fields: FormState['fields'] = [{ kind: 'email', label: 'Email' }, { kind: 'password', label: 'Password' }];
const ready = (origin: string): FormState => ({ stage: 'credentials', origin, fields, canSubmit: true });

describe('the site a sign-in form is for', () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch(); });
  afterAll(async () => { await browser?.close(); });

  async function open(initial: FormState, results: Array<{ ok: boolean; message?: string; state: FormState }> = []) {
    const submitted: Array<{ values: unknown; expectedOrigin?: string }> = [];
    let push: (state: FormState) => void = () => {};
    const session = {
      cdpUrl: undefined, pageUrl: undefined,
      async frame() { return { data: image, width: 500, height: 720, url: `${requested}/login`, addressInView: true, navigationAvailable: true }; },
      async input() {}, async inspectForm() { return initial; },
      onFormState(listener: (state: FormState) => void) { push = listener; return () => {}; },
      async submitForm(values: unknown, expectedOrigin?: string) { submitted.push({ values, expectedOrigin }); return results.shift() ?? { ok: true, state: ready(requested) }; },
      async close() {},
    } as unknown as BrowserSession;
    const bridge = await createBridge({ ownerToken: 'site-owner', agentToken: 'site-agent', port: 0, staticDir: resolve('apps/web/dist'), browserFactory: async () => session });
    const client = new BridgeClient({ url: bridge.url, token: 'site-agent' });
    await client.create({ agent: 'Site test', title: 'Sign in to Example', url: `${requested}/login`, ttlSeconds: 120 });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    await page.goto(`${bridge.url}/#${new URLSearchParams({ bridge: bridge.url, token: 'site-owner' })}`);
    await page.getByRole('button', { name: /Sign in to Example/ }).click();
    await page.getByRole('button', { name: 'Approve & open', exact: true }).click();
    return { page, submitted, push: (state: FormState) => push(state), async close() { await context.close(); await bridge.close(); } };
  }

  it('opens at once but sends nothing until the site is known, keeping what was typed', async () => {
    const test = await open({ stage: 'credentials', origin: '', fields, canSubmit: false, hint: 'Waiting for the website to load.' });
    try {
      await test.page.locator('#guided-username').fill('owner@example.invalid');
      await test.page.locator('#guided-password').fill('synthetic-site-form-5');
      expect(await test.page.getByRole('button', { name: /Waiting for the website/ }).isDisabled()).toBe(true);
      await test.page.locator('#guided-password').press('Enter');
      expect(test.submitted).toEqual([]);
      test.push(ready(requested));
      const signIn = test.page.getByRole('button', { name: 'Sign in', exact: true });
      await expect.poll(() => signIn.isEnabled()).toBe(true);
      expect(await test.page.locator('.guided-warn').count()).toBe(0);
      await signIn.click();
      await expect.poll(() => test.submitted).toEqual([{ values: [{ kind: 'email', value: 'owner@example.invalid' }, { kind: 'password', value: 'synthetic-site-form-5' }], expectedOrigin: requested }]);
    } finally { await test.close(); }
  });

  it('names another site, drops what was typed for the first, and sends the site it named', async () => {
    const test = await open(ready(requested));
    try {
      await test.page.locator('#guided-password').fill('synthetic-site-form-6');
      test.push(ready(elsewhere));
      const warning = test.page.locator('.guided-warn');
      await warning.waitFor({ state: 'visible' });
      expect(await warning.innerText()).toContain(requested);
      expect(await warning.innerText()).toContain(elsewhere);
      expect(await test.page.getByRole('heading', { name: 'Sign in to accounts.example.net' }).isVisible()).toBe(true);
      expect(await test.page.locator('#guided-password').inputValue()).toBe('');
      expect(await test.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await test.page.locator('#guided-username').fill('owner@example.invalid');
      await test.page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect.poll(() => test.submitted.at(-1)?.expectedOrigin).toBe(elsewhere);
    } finally { await test.close(); }
  });

  it('says why nothing was typed when the page turned out to be another site', async () => {
    const test = await open(ready(requested), [{ ok: false, message: 'The website address changed, so nothing more was typed. Check the address and try again.', state: ready(elsewhere) }]);
    try {
      await test.page.locator('#guided-username').fill('owner@example.invalid');
      await test.page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await test.page.locator('.guided-warn').waitFor({ state: 'visible' });
      await expect.poll(() => test.page.locator('.guided-error').allInnerTexts()).toEqual(['The website address changed, so nothing more was typed. Check the address and try again.']);
    } finally { await test.close(); }
  });

  it('uses the live page with an older bridge that cannot name the site', async () => {
    const test = await open(ready(''));
    try {
      await test.page.locator('.remote-screen img').waitFor({ state: 'visible' });
      expect(await test.page.locator('form.guided-login-form').count()).toBe(0);
    } finally { await test.close(); }
  });
});
