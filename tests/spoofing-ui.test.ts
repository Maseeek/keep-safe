import { resolve } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBridge } from '../packages/bridge/src/server';
import type { BrowserSession } from '../packages/bridge/src/browser';
import { BridgeClient } from '../packages/mcp/src/client';
import type { FormState } from '../packages/shared/src/protocol';

// What the owner is shown and what the phone sends when a page, or the agent,
// tries to pass for a website they know. The browser is a stand-in for a
// Chrome window. Every value is synthetic.
const image = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';
const fields: FormState['fields'] = [{ kind: 'username', label: 'Email or username' }, { kind: 'password', label: 'Password' }];
const form = (origin: string, more: Partial<FormState> = {}): FormState => ({ stage: 'credentials', origin, fields, canSubmit: true, ...more });
const otp = (origin: string): FormState => ({ stage: 'otp', origin, fields: [{ kind: 'otp', label: 'Verification code' }], canSubmit: true });
const render = 'https://dashboard.render.com'; const github = 'https://github.com'; const fake = 'https://githup.com';
const secret = 'synthetic-github-21';

describe('a page or an agent that passes for another website', () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch(); });
  afterAll(async () => { await browser?.close(); });

  async function open(url: string, initial: FormState, { approve = true, fill = true } = {}) {
    const submitted: unknown[] = []; const inputs: Array<{ type: string; [key: string]: unknown }> = []; const filled: unknown[] = []; const pressed: unknown[] = [];
    let push: (state: FormState) => void = () => {}; let current = initial; let refuse = '';
    const session = {
      cdpUrl: undefined, pageUrl: undefined,
      async frame() { return { data: image, width: 500, height: 720, url, addressInView: true, navigationAvailable: true }; },
      async input(message: { type: string }) { inputs.push(message); return message.type === 'click' || message.type === 'key' || (message as { tap?: boolean }).tap === true ? { editable: true, kind: 'password' } : undefined; },
      async inspectForm() { return current; },
      onFormState(listener: (state: FormState) => void) { push = listener; return () => {}; },
      async submitForm(values: unknown, expectedOrigin?: string) { submitted.push({ values, expectedOrigin }); return { ok: true, state: current }; },
      async clickSso(provider: string, expectedOrigin?: string) { pressed.push({ provider, expectedOrigin }); return { ok: true, state: current }; },
      ...(fill ? { async fillField(value: string, isSecret: boolean, expectedOrigin: string) { if (refuse === 'fail') throw new Error('Synthetic failure.'); if (refuse) return { ok: false, message: refuse }; filled.push({ value, secret: isSecret, expectedOrigin }); return { ok: true }; } } : {}),
      async close() {},
    } as unknown as BrowserSession;
    const bridge = await createBridge({ ownerToken: 'spoof-owner', agentToken: 'spoof-agent', port: 0, staticDir: resolve('apps/web/dist'), browserFactory: async () => session });
    const client = new BridgeClient({ url: bridge.url, token: 'spoof-agent' });
    const request = await client.create({ agent: 'Spoof test', title: 'Sign in to Example', url: `${url}/login`, ttlSeconds: 120 });
    const context = await browser.newContext({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true } });
    const app = bridge.url.replace('127.0.0.1', 'localhost');
    await page.goto(`${app}/#${new URLSearchParams({ bridge: app, token: 'spoof-owner' })}`);
    const tabs = page.getByRole('navigation', { name: 'Mobile navigation' });
    await tabs.getByRole('button', { name: 'Connectors' }).click();
    await page.getByRole('button', { name: 'Connect GitHub', exact: true }).click();
    await page.locator('#sso-user-github').fill('octo-owner');
    await page.locator('#sso-pass-github').fill(secret);
    await page.getByRole('button', { name: 'Save GitHub with passkey', exact: true }).click();
    await page.getByText('GitHub connected on this phone.').waitFor();
    await tabs.getByRole('button', { name: 'Inbox' }).click();
    await page.getByRole('button', { name: /Sign in to Example/ }).click();
    if (approve) await page.getByRole('button', { name: 'Approve & open', exact: true }).click();
    return { page, request, submitted, inputs, filled, pressed, push: (state: FormState) => { current = state; push(state); }, refuse: (message: string) => { refuse = message; }, async close() { await context.close(); await bridge.close(); } };
  }
  const fits = (page: import('playwright').Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

  it('keeps the end of the website\'s name in view in the inbox, whatever the agent calls itself', async () => {
    const bridge = await createBridge({ ownerToken: 'spoof-owner', agentToken: 'spoof-agent', port: 0, staticDir: resolve('apps/web/dist') });
    const context = await browser.newContext({ viewport: { width: 320, height: 800 }, isMobile: true, hasTouch: true });
    try {
      await new BridgeClient({ url: bridge.url, token: 'spoof-agent' }).create({ agent: 'github.com '.repeat(7).trim(), title: 'Sign in to GitHub', url: 'https://github.com.account-security.session-check.example.net/', ttlSeconds: 120 });
      const page = await context.newPage();
      await page.goto(`${bridge.url}/#${new URLSearchParams({ bridge: bridge.url, token: 'spoof-owner' })}`);
      const site = page.locator('.request-site');
      await site.waitFor();
      const [label, text] = await Promise.all([site.boundingBox(), site.locator('bdi').boundingBox()]);
      expect(label!.width).toBeGreaterThan(90);
      expect(text!.x + text!.width).toBeLessThanOrEqual(label!.x + label!.width + 1);
      expect(label!.x + label!.width).toBeLessThanOrEqual(320);
      expect(await fits(page)).toBe(true);
    } finally { await context.close(); await bridge.close(); }
  });

  it('says before the approval that the agent\'s website only looks like one the owner knows', async () => {
    const test = await open(fake, form(fake), { approve: false });
    try {
      const doubt = test.page.locator('.site-doubt');
      await doubt.waitFor();
      expect(await doubt.innerText()).toContain('This is not github.com');
      expect(await doubt.innerText()).toContain('githup.com');
      expect(await fits(test.page)).toBe(true);
    } finally { await test.close(); }
  });

  it('gives a look-alike no boxes, no saved login and no buttons until the owner knows its name', async () => {
    const test = await open(render, form(render, { providers: [{ provider: 'github', label: 'GitHub' }] }));
    const { page } = test;
    try {
      await page.locator('#guided-username').fill('octo-owner');
      test.push(form(fake, { providers: [{ provider: 'google', label: 'Google' }] }));
      const doubt = page.locator('.guided-doubt');
      await doubt.waitFor();
      expect(await doubt.innerText()).toContain('This is not github.com');
      expect(await doubt.innerText()).toContain('dashboard.render.com');
      for (const part of ['#guided-username', '#guided-password', '.guided-sso-button', '.guided-vault-box']) expect(await page.locator(part).count(), part).toBe(0);
      expect(await fits(page)).toBe(true);
      // A code page of the same site is no way round it.
      test.push(otp(fake));
      await expect.poll(() => page.locator('.guided-doubt').count()).toBe(1);
      expect(await page.locator('#guided-otp').count()).toBe(0);
      test.push(form(fake));
      await page.getByRole('button', { name: 'I know this website, show the form' }).click();
      await page.locator('#guided-username').waitFor();
      expect(await page.locator('#guided-username').inputValue()).toBe('');
      // Even then no login is saved for it, and none of github.com's is offered.
      expect(await page.locator('.guided-save-check, .guided-vault-box').count()).toBe(0);
      await page.locator('.guided-warn').waitFor();
      // Another look-alike is another decision.
      test.push(form('https://github-login.com'));
      await doubt.waitFor();
      expect(test.submitted).toEqual([]); expect(test.pressed).toEqual([]);
    } finally { await test.close(); }
  });

  it('tells a provider\'s own sign-in page from any other site, and warns on a code page too', async () => {
    const test = await open(render, form(render));
    const { page } = test;
    try {
      await page.locator('#guided-username').waitFor();
      test.push(form(github));
      const note = page.locator('.guided-note-site');
      await note.waitFor();
      expect(await note.innerText()).toContain('GitHub’s own sign-in page');
      expect(await page.locator('.guided-warn').count()).toBe(0);
      // A code asked for by a site the agent never named.
      test.push(otp('https://accounts.example.net'));
      const warn = page.locator('.guided-warn');
      await warn.waitFor();
      expect(await warn.innerText()).toContain('https://accounts.example.net');
      expect(await page.locator('.guided-card').innerText()).toContain('Never one that somebody sent you');
    } finally { await test.close(); }
  });

  it('shows the address read from Chrome beside the picture, and follows it', async () => {
    const test = await open(render, form(render));
    const { page } = test;
    try {
      await page.getByRole('tab', { name: 'Live browser' }).click();
      await page.locator('.remote-screen img').waitFor();
      await expect.poll(() => page.locator('.address').innerText()).toBe(render);
      // The page leaves, and its picture can show whatever it likes.
      test.push({ stage: 'browser', origin: 'https://evil.example', fields: [] });
      await expect.poll(() => page.locator('.address').innerText()).toBe('https://evil.example');
      expect(await page.locator('.address.is-moved').count()).toBe(1);
      test.push({ stage: 'browser', origin: fake, fields: [] });
      await page.locator('.site-doubt').waitFor();
      // A long address keeps its end in view: the start can be anyone's.
      const long = 'https://github.com.account-security.session-check.example.net';
      test.push({ stage: 'browser', origin: long, fields: [] });
      await expect.poll(() => page.locator('.address').innerText()).toBe(long);
      const [label, text] = await Promise.all([page.locator('.address-label').boundingBox(), page.locator('.address-label bdi').boundingBox()]);
      expect(text!.width).toBeGreaterThan(label!.width);
      expect(text!.x + text!.width).toBeLessThanOrEqual(label!.x + label!.width + 1);
      // Where it cannot be told, no address is claimed.
      test.push({ stage: 'browser', origin: '', fields: [] });
      await expect.poll(() => page.locator('.address').innerText()).toBe('Address shown in page');
      expect(await page.locator('.site-doubt').count()).toBe(0);
    } finally { await test.close(); }
  });

  it('fills a saved login in the live view only on the site Chrome reports, by a checked message and never as plain typing', async () => {
    const test = await open(github, form(github));
    const { page } = test;
    try {
      await page.getByRole('tab', { name: 'Live browser' }).click();
      await page.locator('.remote-screen img').waitFor();
      // The agent asked for GitHub, and the page went to another site.
      test.push({ stage: 'browser', origin: 'https://evil.example', fields: [] });
      await expect.poll(() => page.locator('.address').innerText()).toBe('https://evil.example');
      await page.getByRole('button', { name: 'Passwords', exact: true }).click();
      await page.getByText('Saved on this phone for evil.example', { exact: true }).waitFor();
      expect(await page.getByRole('button', { name: 'Unlock with passkey', exact: true }).count()).toBe(0);
      // Nor where the site is not known.
      test.push({ stage: 'browser', origin: '', fields: [] });
      await page.getByText('Saved on this phone for this page', { exact: true }).waitFor();
      expect(await page.getByRole('button', { name: 'Unlock with passkey', exact: true }).count()).toBe(0);
      expect(await page.getByRole('button', { name: 'Save to this phone' }).isDisabled()).toBe(true);
      test.push({ stage: 'browser', origin: github, fields: [] });
      await page.getByRole('button', { name: 'Unlock with passkey', exact: true }).click();
      await page.getByRole('button', { name: 'More browser tools' }).click();
      await page.getByTitle('Press Tab in browser').click();
      const fill = page.getByRole('button', { name: 'Fill password for octo-owner', exact: true });
      await expect.poll(() => fill.isEnabled()).toBe(true);
      await fill.click();
      await expect.poll(() => test.filled).toEqual([{ value: secret, secret: true, expectedOrigin: github }]);
      expect(JSON.stringify(test.inputs)).not.toContain(secret);
      expect(test.inputs.some(item => item.type === 'text')).toBe(false);
      test.refuse('The website address changed, so nothing more was typed.');
      await fill.click();
      await page.getByRole('alert').filter({ hasText: 'The website address changed' }).waitFor();
      expect(test.filled).toHaveLength(1);
      // A browser that failed says so at once, instead of after the longest it could have taken.
      test.refuse('fail');
      await fill.click();
      await page.getByRole('alert').filter({ hasText: 'The requested action was not accepted' }).waitFor({ timeout: 5000 });
      await expect.poll(() => fill.isEnabled(), { timeout: 5000 }).toBe(true);
    } finally { await test.close(); }
  });

  it('raises the keyboard for a slow press in the live view, and not for a drag', async () => {
    const test = await open(github, form(github));
    const { page } = test;
    try {
      await page.getByRole('tab', { name: 'Live browser' }).click();
      const screen = page.locator('.remote-screen img');
      await screen.waitFor();
      await page.waitForTimeout(400);
      const box = (await screen.boundingBox())!;
      const cdp = await page.context().newCDPSession(page);
      const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', point?: { x: number; y: number }) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [{ ...point, id: 0 }] : [] });
      const mouse = () => test.inputs.filter(item => item.type === 'mouse');
      const keyboard = page.locator('.live-keyboard-input');
      const typing = () => keyboard.evaluate(element => element === document.activeElement);
      // Held for longer than a tap. A finger is never quite still.
      await touch('touchStart', at);
      await page.waitForTimeout(500);
      await touch('touchMove', { x: at.x + 2, y: at.y + 1 });
      await touch('touchEnd');
      await expect.poll(() => mouse().at(-1)).toMatchObject({ phase: 'up', tap: true });
      await expect.poll(typing).toBe(true);
      // Held and dragged, as for a slider: not a press.
      await page.getByRole('button', { name: 'Hide keyboard', exact: true }).click();
      await expect.poll(typing).toBe(false);
      await touch('touchStart', at);
      await page.waitForTimeout(500);
      for (const step of [10, 25, 40]) await touch('touchMove', { x: at.x + step, y: at.y });
      await touch('touchEnd');
      await expect.poll(() => mouse().at(-1)?.phase).toBe('up');
      expect(mouse().at(-1)!.tap).toBeUndefined();
      await page.waitForTimeout(300);
      expect(await typing()).toBe(false);
    } finally { await test.close(); }
  }, 60_000);

  it('fills nothing through a browser that cannot check the site', async () => {
    const test = await open(github, form(github), { fill: false });
    const { page } = test;
    try {
      await page.getByRole('tab', { name: 'Live browser' }).click();
      await page.locator('.remote-screen img').waitFor();
      await page.getByRole('button', { name: 'Passwords', exact: true }).click();
      await page.getByRole('button', { name: 'Unlock with passkey', exact: true }).click();
      await page.getByRole('button', { name: 'More browser tools' }).click();
      await page.getByTitle('Press Tab in browser').click();
      const fill = page.getByRole('button', { name: 'Fill password for octo-owner', exact: true });
      await expect.poll(() => fill.isEnabled()).toBe(true);
      await fill.click();
      await page.getByRole('alert').filter({ hasText: 'does not fill saved logins' }).waitFor();
      expect(JSON.stringify(test.inputs)).not.toContain(secret);
    } finally { await test.close(); }
  });
});
