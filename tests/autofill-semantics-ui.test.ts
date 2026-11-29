import { resolve } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBridge } from '../packages/bridge/src/server';
import { BridgeClient } from '../packages/mcp/src/client';
import { startLoginFixture } from './fixtures/login-site';
import { switchToLiveBrowser } from './helpers/live-browser';

const ownerToken = 'autofill-ui-owner';
const agentToken = 'autofill-ui-agent';

describe('Android / Pixel 7 password manager autofill semantics (#23)', () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch(); });
  afterAll(async () => { await browser?.close(); });

  it('maintains valid Chromium autofill form semantics on both Form-First and the live Passwords tray', async () => {
    const fixture = await startLoginFixture();
    const bridge = await createBridge({ ownerToken, agentToken, port: 0, allowLocalUrls: true, staticDir: resolve('apps/web/dist') });
    const client = new BridgeClient({ url: bridge.url, token: agentToken });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await context.newPage();
    try {
      await client.create({ agent: 'Autofill Agent', title: 'Sign in check', url: `${fixture.origin}/login`, ttlSeconds: 120 });
      await page.goto(`${bridge.url}/#${new URLSearchParams({ bridge: bridge.url, token: ownerToken })}`);
      await expect.poll(() => page.getByText('Bridge connected', { exact: true }).count()).toBeGreaterThan(0);
      await page.getByRole('button', { name: /Sign in check/ }).click();
      await page.getByRole('button', { name: 'Approve & open', exact: true }).click();

      // 1) Form-First card autofill checks
      const guidedForm = page.locator('form.guided-login-form');
      await guidedForm.waitFor({ state: 'visible' });
      const guidedAudit = await guidedForm.evaluate(form => {
        const user = form.querySelector<HTMLInputElement>('#guided-username');
        const pass = form.querySelector<HTMLInputElement>('#guided-password');
        const check = (el: HTMLInputElement | null) => el ? {
          visible: getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden',
          disabled: el.disabled,
          readOnly: el.readOnly,
          autocomplete: el.getAttribute('autocomplete'),
          type: el.type,
        } : null;
        return {
          method: form.getAttribute('method'),
          action: form.getAttribute('action'),
          autocomplete: form.getAttribute('autocomplete'),
          user: check(user),
          pass: check(pass),
        };
      });
      expect(guidedAudit).toEqual({
        method: 'post',
        action: '#sign-in',
        autocomplete: 'on',
        user: { visible: true, disabled: false, readOnly: false, autocomplete: 'username', type: 'email' },
        pass: { visible: true, disabled: false, readOnly: false, autocomplete: 'current-password', type: 'password' },
      });
      expect(await page.getByRole('button', { name: /Copy site/ }).isVisible()).toBe(true);

      // 2) Live browser Passwords tray autofill checks
      await switchToLiveBrowser(page);
      await page.locator('.remote-screen img').waitFor({ state: 'visible' });
      await page.getByRole('button', { name: /Passwords/ }).click();
      const trayForm = page.locator('form#credential-form');
      await trayForm.waitFor({ state: 'visible' });
      const trayAudit = await trayForm.evaluate(form => {
        const user = form.querySelector<HTMLInputElement>('#credential-username');
        const pass = form.querySelector<HTMLInputElement>('#credential-password');
        const check = (el: HTMLInputElement | null) => el ? {
          visible: getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden',
          disabled: el.disabled,
          readOnly: el.readOnly,
          autocomplete: el.getAttribute('autocomplete'),
          type: el.type,
        } : null;
        return {
          method: form.getAttribute('method'),
          action: form.getAttribute('action'),
          autocomplete: form.getAttribute('autocomplete'),
          activeId: document.activeElement?.id ?? null,
          user: check(user),
          pass: check(pass),
        };
      });
      expect(trayAudit.method).toBe('post');
      expect(trayAudit.action).toBe('#sign-in');
      expect(trayAudit.autocomplete).toBe('on');
      expect(trayAudit.activeId).toBe('credential-username');
      expect(trayAudit.user).toMatchObject({ visible: true, disabled: false, readOnly: false, autocomplete: 'username' });
      expect(trayAudit.pass).toMatchObject({ visible: true, disabled: false, readOnly: false, autocomplete: 'current-password', type: 'password' });
      expect(await trayForm.getByRole('button', { name: /Copy site/ }).isVisible()).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    } finally {
      await context.close();
      await bridge.close();
      await fixture.close();
    }
  }, 60_000);
});
