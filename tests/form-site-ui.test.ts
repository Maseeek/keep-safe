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

  async function open(initial: FormState, results: Array<{ ok: boolean; message?: string; state: FormState }> = [], connected = false) {
    const submitted: Array<{ values: unknown; expectedOrigin?: string }> = [];
    let push: (state: FormState) => void = () => {};
    // The bridge asks again by itself, and the page is still where it last was.
    let current = initial;
    const pressed: Array<{ provider: string; expectedOrigin?: string }> = [];
    const session = {
      cdpUrl: undefined, pageUrl: undefined,
      async frame() { return { data: image, width: 500, height: 720, url: `${requested}/login`, addressInView: true, navigationAvailable: true }; },
      async input() {}, async inspectForm() { return current; },
      onFormState(listener: (state: FormState) => void) { push = listener; return () => {}; },
      async submitForm(values: unknown, expectedOrigin?: string) { submitted.push({ values, expectedOrigin }); return results.shift() ?? { ok: true, state: ready(requested) }; },
      async clickSso(provider: string, expectedOrigin?: string) { pressed.push({ provider, expectedOrigin }); return { ok: true, state: ready('https://github.com') }; },
      async close() {},
    } as unknown as BrowserSession;
    const bridge = await createBridge({ ownerToken: 'site-owner', agentToken: 'site-agent', port: 0, staticDir: resolve('apps/web/dist'), browserFactory: async () => session });
    const client = new BridgeClient({ url: bridge.url, token: 'site-agent' });
    await client.create({ agent: 'Site test', title: 'Sign in to Example', url: `${requested}/login`, ttlSeconds: 120 });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    // Passkeys need a named host.
    const app = connected ? bridge.url.replace('127.0.0.1', 'localhost') : bridge.url;
    if (connected) {
      const cdp = await context.newCDPSession(page);
      await cdp.send('WebAuthn.enable');
      await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true } });
    }
    await page.goto(`${app}/#${new URLSearchParams({ bridge: app, token: 'site-owner' })}`);
    if (connected) {
      const tabs = page.getByRole('navigation', { name: 'Mobile navigation' });
      await tabs.getByRole('button', { name: 'Connectors' }).click();
      for (const [name, username, password] of [['Google', 'owner@gmail.invalid', 'synthetic-google-8'], ['GitHub', 'octo-owner', 'synthetic-github-8']]) {
        await page.getByRole('button', { name: `Connect ${name}`, exact: true }).click();
        await page.locator(`#sso-user-${name.toLowerCase()}`).fill(username);
        await page.locator(`#sso-pass-${name.toLowerCase()}`).fill(password);
        await page.getByRole('button', { name: `Save ${name} with passkey`, exact: true }).click();
        await page.getByText(`${name} connected on this phone.`).waitFor();
      }
      await tabs.getByRole('button', { name: 'Inbox' }).click();
    }
    await page.getByRole('button', { name: /Sign in to Example/ }).click();
    await page.getByRole('button', { name: 'Approve & open', exact: true }).click();
    return { page, submitted, pressed, push: (state: FormState) => { current = state; push(state); }, fail: (result: { ok: boolean; message?: string; state: FormState }) => { results.push(result); }, async close() { await context.close(); await bridge.close(); } };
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

  it('saves a login only for the site whose box the owner ticked', async () => {
    const test = await open(ready(requested), [], true);
    const { page } = test;
    const savedFor = () => page.evaluate(() => (JSON.parse(localStorage.getItem('keep-safe.vault.v1') ?? '{"entries":[]}') as { entries: Array<{ origin: string }> }).entries.map(entry => entry.origin).sort());
    const tick = page.getByRole('checkbox', { name: /Save .*login on this phone/ });
    const submit = async () => {
      await page.locator('#guided-username').fill('owner@example.invalid');
      await page.locator('#guided-password').fill('synthetic-site-form-9');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    };
    try {
      const before = await savedFor();
      await tick.check();
      // The page moved on before anything was sent.
      test.push(ready(elsewhere));
      await page.getByRole('heading', { name: 'Sign in to accounts.example.net' }).waitFor();
      expect(await tick.isChecked()).toBe(false);
      await submit();
      await expect.poll(() => test.submitted.length).toBe(1);
      expect(await savedFor()).toEqual(before);
      // Nor where there is no box to tick, because the connection is not protected.
      test.push(ready(requested));
      await page.getByRole('heading', { name: 'Sign in to accounts.example.com' }).waitFor();
      await tick.check();
      test.push(ready('http://accounts.example.com'));
      await expect.poll(() => tick.count()).toBe(0);
      await submit();
      await expect.poll(() => test.submitted.length).toBe(2);
      expect(await savedFor()).toEqual(before);
      // And where it was ticked, it is saved.
      test.push(ready(requested));
      await tick.check();
      await submit();
      await expect.poll(savedFor).toEqual([...before, requested].sort());
    } finally { await test.close(); }
  }, 60_000);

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

  it('brings the form back on the next site that asks, after the owner chose the live page', async () => {
    const test = await open(ready(requested));
    try {
      const form = test.page.locator('form.guided-login-form');
      const back = test.page.getByRole('button', { name: 'Sign-in form', exact: true });
      const liveTab = test.page.getByRole('tab', { name: 'Live browser', exact: true });
      await form.waitFor();
      await liveTab.click();
      await test.page.locator('.remote-screen img').waitFor();
      // The way back stays on screen.
      expect(await back.isVisible()).toBe(true);
      test.push({ ...ready(requested), fields: [fields[1]] });
      await test.page.waitForTimeout(300);
      expect(await form.count()).toBe(0);
      // The provider's login page is a new site: the form is the default again.
      test.push(ready(elsewhere));
      await form.waitFor();
      await liveTab.click();
      await test.page.locator('.remote-screen img').waitFor();
      // Back on the first site, the owner's choice there stands.
      test.push(ready(requested));
      await test.page.waitForTimeout(300);
      expect(await form.count()).toBe(0);
      await back.click();
      await form.waitFor();
    } finally { await test.close(); }
  });

  it('takes a username that is not an email address, whichever box the page has', async () => {
    for (const kind of ['username', 'email'] as const) {
      const test = await open({ ...ready(requested), fields: [{ kind, label: 'Email or username' }, fields[1]] });
      try {
        await test.page.locator('#guided-username').fill('octo-owner');
        await test.page.locator('#guided-password').fill('synthetic-site-form-7');
        await test.page.getByRole('button', { name: 'Sign in', exact: true }).click();
        await expect.poll(() => test.submitted).toEqual([{ values: [{ kind, value: 'octo-owner' }, { kind: 'password', value: 'synthetic-site-form-7' }], expectedOrigin: requested }]);
      } finally { await test.close(); }
    }
  });

  it('puts the login saved for this site first, fills the boxes with it on request, and sends it nowhere else', async () => {
    const github: FormState = { stage: 'credentials', origin: 'https://github.com', fields: [{ kind: 'username', label: 'Email or username' }, fields[1]], providers: [{ provider: 'google', label: 'Continue with Google' }, { provider: 'apple', label: 'Continue with Apple' }], canSubmit: true };
    const test = await open({ ...ready(requested), origin: requested }, [{ ok: false, message: 'Check the live browser.', state: github }], true);
    const { page } = test;
    try {
      const user = page.locator('#guided-username'); const pass = page.locator('#guided-password');
      const fill = page.getByRole('button', { name: 'Only fill the boxes below' });
      await user.waitFor();
      expect(await fill.count()).toBe(0);
      test.push(github);
      const own = page.getByRole('button', { name: 'Sign in with saved GitHub', exact: true });
      const google = page.getByRole('button', { name: 'Sign in with saved Google', exact: true });
      await own.waitFor();
      expect((await own.boundingBox())!.y).toBeLessThan((await google.boundingBox())!.y);
      expect(await user.inputValue()).toBe('');
      await fill.click();
      await expect.poll(() => user.inputValue()).toBe('octo-owner');
      expect(await pass.inputValue()).toBe('synthetic-github-8');
      expect(await pass.getAttribute('type')).toBe('password');
      // The boxes are below the saved login, and Sign in is brought into view with them.
      const signIn = page.getByRole('button', { name: 'Sign in', exact: true });
      expect(await signIn.evaluate(button => { const card = button.closest('.guided-card')!.getBoundingClientRect(); return button.getBoundingClientRect().bottom <= card.bottom + 1; })).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      // Nothing is sent until the owner says so.
      expect(test.submitted).toEqual([]);
      // Another site never gets to see what was filled, even sent in the moment
      // the form already names the new site and the boxes are not yet empty.
      await page.evaluate(() => {
        const pill = document.querySelector('.guided-site-pill')!;
        const form = document.querySelector<HTMLFormElement>('form.guided-login-form')!;
        const watch = new MutationObserver(() => {
          if (pill.textContent?.includes('github.com')) return;
          watch.disconnect();
          (window as Window & { heldAtSend?: boolean }).heldAtSend = !!form.querySelector<HTMLInputElement>('#guided-password')!.value;
          form.requestSubmit();
        });
        watch.observe(pill, { subtree: true, childList: true, characterData: true });
      });
      test.push(ready(elsewhere));
      await page.locator('.guided-warn').waitFor();
      await page.locator('.guided-error').filter({ hasText: 'your saved login was not sent' }).waitFor();
      expect(await page.evaluate(() => (window as Window & { heldAtSend?: boolean }).heldAtSend)).toBe(true);
      await expect.poll(() => pass.inputValue()).toBe('');
      expect(await fill.count()).toBe(0);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.locator('.guided-error').filter({ hasText: 'Enter your sign-in details' }).waitFor();
      expect(test.submitted).toEqual([]);
      test.push(github);
      await fill.click();
      await expect.poll(() => user.inputValue()).toBe('octo-owner');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      const sent = { values: [{ kind: 'username', value: 'octo-owner' }, { kind: 'password', value: 'synthetic-github-8' }], expectedOrigin: 'https://github.com' };
      await expect.poll(() => test.submitted).toEqual([sent]);
      expect(await pass.inputValue()).toBe('');
      // One tap does both, and a failure is said beside the button that caused it.
      test.fail({ ok: false, message: 'The field changed before typing finished.', state: github });
      await own.click();
      await expect.poll(() => test.submitted).toEqual([sent, sent]);
      const error = page.locator('.guided-error');
      await error.filter({ hasText: 'The field changed' }).waitFor();
      expect((await error.boundingBox())!.y).toBeLessThan((await own.boundingBox())!.y);
      expect(await page.locator('body').innerText()).not.toContain('synthetic-github-8');
    } finally { await test.close(); }
  }, 60_000);

  it('offers the page\'s own sign-in buttons without a saved account, even with no password box', async () => {
    const test = await open({ stage: 'credentials', origin: requested, fields: [], providers: [{ provider: 'github', label: 'Continue with GitHub' }], canSubmit: false });
    try {
      await test.page.getByRole('button', { name: 'Continue with GitHub', exact: true }).click();
      const form = test.page.locator('form.guided-login-form');
      await form.waitFor();
      expect(test.pressed).toEqual([{ provider: 'github', expectedOrigin: requested }]);
      expect(test.submitted).toEqual([]);
      expect(await test.page.getByRole('heading', { name: 'Sign in to github.com' }).isVisible()).toBe(true);
    } finally { await test.close(); }
  });
});
