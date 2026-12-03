import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBridge } from '../packages/bridge/src/server';
import { BridgeClient } from '../packages/mcp/src/client';
import { serverMessage } from './helpers/socket-frames';

const ownerToken = 'decline-note-owner-secret';
const agentToken = 'decline-note-agent-secret';
const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

describe('a note for the agent when declining', () => {
  let browser: Browser;
  let image: string;
  beforeAll(async () => {
    browser = await chromium.launch();
    const fixture = await browser.newPage({ viewport: { width: 390, height: 720 } });
    await fixture.setContent('<h1>Synthetic browser fixture</h1>');
    image = (await fixture.screenshot({ type: 'jpeg' })).toString('base64');
    await fixture.close();
  });
  afterAll(async () => { await browser?.close(); });

  async function start(context: BrowserContext, options: { paired?: boolean } = {}) {
    const inputs: unknown[] = [];
    const bridge = await createBridge({
      ownerToken, agentToken, port: 0, staticDir: resolve('apps/web/dist'),
      browserFactory: async ({ url }) => ({ frame: async () => ({ data: image, width: 390, height: 720, url }), input: async message => { inputs.push(message); }, close: async () => {} }),
    });
    const client = new BridgeClient({ url: bridge.url, token: agentToken });
    const page = await context.newPage();
    const errors: string[] = [];
    /** Everything that left the phone, as a tunnel would see it. */
    const http: Array<{ url: string; body: string }> = [];
    const sent: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (request.method() === 'POST') http.push({ url: request.url(), body: request.postData() ?? '' }); });
    page.on('websocket', socket => socket.on('framesent', ({ payload }) => sent.push(payload.toString())));
    const request = await client.create({ agent: 'Note test', title: 'Sign in to the workspace', url: 'https://example.com/login', ttlSeconds: 600 });
    if (options.paired) {
      const invite = await fetch(`${bridge.url}/api/pairing`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } });
      await page.goto(`${bridge.url}/#pair=${(await invite.json() as { code: string }).code}`);
      await page.getByRole('button', { name: 'Done', exact: true }).click();
    } else await page.goto(`${bridge.url}/#${new URLSearchParams({ bridge: bridge.url, token: ownerToken })}`);
    await page.getByText('Bridge connected', { exact: true }).waitFor();
    await page.getByRole('button', { name: /Note test/ }).click();
    return { bridge, client, page, errors, http, sent, inputs, request, close: async () => { await context.close(); await bridge.close(); } };
  }
  const dialog = (page: Page) => page.getByRole('alertdialog', { name: 'Decline this request' });
  const noteBox = (page: Page) => page.getByLabel('Note for your agent', { exact: true });
  const add = (page: Page) => page.getByRole('button', { name: 'Add a note for your agent', exact: true });

  it('is off unless asked for: declining is the same two taps and sends no note', async () => {
    const flow = await start(await browser.newContext(phone));
    const { page } = flow;
    try {
      await page.getByRole('button', { name: 'Decline', exact: true }).click();
      await add(page).waitFor();
      expect(await noteBox(page).count()).toBe(0);
      // The safe choice still has the focus, so nothing raises a keyboard.
      expect(await dialog(page).getByRole('button', { name: 'Cancel', exact: true }).evaluate(element => element === document.activeElement)).toBe(true);
      await page.getByRole('button', { name: 'Yes, decline', exact: true }).click();
      await page.getByText('Request declined. Your agent has been notified.', { exact: true }).waitFor();
      const result = await flow.client.get(flow.request.id);
      expect(result.status).toBe('denied');
      expect(result).not.toHaveProperty('declineNote');
      expect(flow.http.filter(item => item.url.endsWith('/deny'))).toEqual([{ url: `${flow.bridge.url}/api/requests/${flow.request.id}/deny`, body: '{}' }]);
      expect(flow.sent.some(message => message.includes('"decline"'))).toBe(false);
      expect(flow.errors).toEqual([]);
    } finally { await flow.close(); }
  });

  it('gives the agent a note from a paired phone, end-to-end encrypted on the way', async () => {
    const flow = await start(await browser.newContext(phone), { paired: true });
    const { page } = flow;
    try {
      await page.getByRole('button', { name: 'Decline', exact: true }).click();
      await add(page).click();
      expect(await noteBox(page).evaluate(element => element === document.activeElement)).toBe(true);
      expect(await noteBox(page).evaluate(element => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16);
      await page.getByText('Only your agent gets this. Never put a password or code here.', { exact: true }).waitFor();
      await page.keyboard.type('Use the staging site:\nstaging.example.com');
      if (process.env.KEEP_SAFE_QA_SCREENSHOTS) {
        await mkdir('.keep-safe/qa', { recursive: true });
        await page.screenshot({ path: '.keep-safe/qa/decline-note.png' });
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      const waiting = flow.client.wait(flow.request.id, 20);
      await page.getByRole('button', { name: 'Decline and send note', exact: true }).click();
      await page.getByText('Request declined. Your agent has your note.', { exact: true }).waitFor();
      await page.getByRole('heading', { name: 'Request declined.', exact: true }).waitFor();
      expect(await waiting).toMatchObject({ status: 'denied', declineNote: 'Use the staging site:\nstaging.example.com' });
      // No HTTP body carried it, and every socket message after sign-in was sealed.
      expect(flow.http.some(item => item.url.endsWith('/deny') || item.body.includes('staging'))).toBe(false);
      expect(flow.sent.some(message => message.includes('staging') || message.includes('"decline"'))).toBe(false);
      expect(flow.sent.filter(message => serverMessage(message).type === 'enc').length).toBeGreaterThan(0);
      // The phone keeps no copy.
      expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain('staging');
      expect(await page.content()).not.toContain('staging');
      expect(flow.errors).toEqual([]);
    } finally { await flow.close(); }
  });

  it('keeps an unsent note while its dialog is reopened, drops it on request and never carries it to another request', async () => {
    const flow = await start(await browser.newContext(phone));
    const { page } = flow;
    try {
      await flow.client.create({ agent: 'Other agent', title: 'Another sign-in', url: 'https://example.org/login', ttlSeconds: 600 });
      const decline = page.getByRole('button', { name: 'Decline', exact: true });
      await decline.click();
      await add(page).click();
      await noteBox(page).fill('First thoughts');
      await page.keyboard.press('Escape');
      await expect.poll(() => dialog(page).count()).toBe(0);
      await decline.click();
      expect(await noteBox(page).inputValue()).toBe('First thoughts');
      // Only spaces are no note at all.
      await noteBox(page).fill('   ');
      await page.getByRole('button', { name: 'Yes, decline', exact: true }).waitFor();
      await noteBox(page).fill('x'.repeat(450));
      await page.getByText('50 characters left.').waitFor();
      await page.getByRole('button', { name: 'Remove note', exact: true }).click();
      expect(await noteBox(page).count()).toBe(0);
      expect(await add(page).evaluate(element => element === document.activeElement)).toBe(true);
      await add(page).click();
      expect(await noteBox(page).inputValue()).toBe('');
      await noteBox(page).fill('Meant for the first agent');
      await dialog(page).getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.getByRole('button', { name: 'Back to requests' }).click();
      await page.getByRole('button', { name: /Other agent/ }).click();
      await decline.click();
      await add(page).waitFor();
      expect(await noteBox(page).count()).toBe(0);
      expect((await flow.client.get(flow.request.id)).status).toBe('pending');
      expect(flow.errors).toEqual([]);
    } finally { await flow.close(); }
  });

  it('declines nothing and keeps the note when the computer cannot be reached', async () => {
    const context = await browser.newContext(phone);
    await context.addInitScript(() => {
      const opened: WebSocket[] = [];
      (window as unknown as { opened: WebSocket[] }).opened = opened;
      window.WebSocket = class extends WebSocket { constructor(url: string | URL) { super(url); opened.push(this); } };
    });
    const flow = await start(context);
    const { page } = flow;
    try {
      await page.getByRole('button', { name: 'Decline', exact: true }).click();
      await add(page).click();
      await noteBox(page).fill('Use the other account');
      await context.setOffline(true);
      await page.evaluate(() => { for (const socket of (window as unknown as { opened: WebSocket[] }).opened) socket.close(); });
      await expect.poll(() => page.locator('.bridge-status.online').count()).toBe(0);
      await page.getByRole('button', { name: 'Decline and send note', exact: true }).click();
      await page.getByText('Your computer is disconnected. The request was not declined and your note was not sent.', { exact: true }).first().waitFor();
      expect((await flow.client.get(flow.request.id)).status).toBe('pending');
      await context.setOffline(false);
      await page.locator('.bridge-status.online').first().waitFor({ state: 'attached', timeout: 20_000 });
      await page.getByRole('button', { name: 'Decline', exact: true }).click();
      expect(await noteBox(page).inputValue()).toBe('Use the other account');
      await page.getByRole('button', { name: 'Decline and send note', exact: true }).click();
      await expect.poll(async () => (await flow.client.get(flow.request.id)).declineNote).toBe('Use the other account');
      expect(flow.errors).toEqual([]);
    } finally { await flow.close(); }
  }, 45_000);

  it('ends a live session with a note, and types none of it into the website', async () => {
    const flow = await start(await browser.newContext(phone));
    const { page } = flow;
    try {
      await page.getByRole('button', { name: 'Approve & open' }).click();
      await page.locator('.remote-screen img').waitFor();
      await page.getByRole('button', { name: 'End session', exact: true }).click();
      await add(page).click();
      await page.keyboard.type('This asks for the wrong account.');
      await page.getByRole('button', { name: 'End session and send note', exact: true }).click();
      await page.getByRole('heading', { name: 'Request declined.', exact: true }).waitFor();
      const result = await flow.client.get(flow.request.id);
      expect(result).toMatchObject({ status: 'denied', declineNote: 'This asks for the wrong account.' });
      expect(result).not.toHaveProperty('browser');
      expect(flow.inputs.filter(input => ['text', 'key'].includes((input as { type: string }).type))).toEqual([]);
      expect(flow.errors).toEqual([]);
    } finally { await flow.close(); }
  });

  it('keeps the note and the buttons above the phone keyboard', async () => {
    const context = await browser.newContext(phone);
    await context.addInitScript(() => {
      // A phone keyboard shrinks the visual viewport only.
      const viewport = Object.assign(new EventTarget(), { height: 844, width: 390, offsetTop: 0, offsetLeft: 0, scale: 1 });
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
    });
    const flow = await start(context);
    const { page } = flow;
    try {
      await page.getByRole('button', { name: 'Decline', exact: true }).click();
      await add(page).click();
      await noteBox(page).fill('Use the staging site');
      const keyboard = (height: number) => page.evaluate(value => {
        const viewport = window.visualViewport as unknown as EventTarget & { height: number };
        viewport.height = value; viewport.dispatchEvent(new Event('resize'));
      }, height);
      await keyboard(500);
      const bottom = async (name: string) => { const box = (await page.getByRole('button', { name, exact: true }).boundingBox())!; return box.y + box.height; };
      await expect.poll(() => bottom('Cancel')).toBeLessThanOrEqual(500);
      expect(await bottom('Decline and send note')).toBeLessThanOrEqual(500);
      expect((await noteBox(page).boundingBox())!.y).toBeGreaterThanOrEqual(0);
      // On a small screen the dialog scrolls inside the space that is left.
      await keyboard(300);
      await expect.poll(async () => { const box = (await dialog(page).boundingBox())!; return box.y >= 0 && box.y + box.height <= 300; }).toBe(true);
      await keyboard(844);
      await expect.poll(async () => { const box = (await dialog(page).boundingBox())!; return Math.round(box.y + box.height); }).toBe(844);
      expect(flow.errors).toEqual([]);
    } finally { await flow.close(); }
  });

  it('is not offered by a bridge that cannot pass it on, where declining still works', async () => {
    const context = await browser.newContext(phone);
    await context.addInitScript(() => {
      const parse = JSON.parse;
      JSON.parse = (text, reviver) => {
        const value = parse(text, reviver);
        if (value?.type === 'ready') delete value.info.declineNotesAvailable;
        return value;
      };
    });
    await context.route('**/api/info', async route => {
      const response = await route.fetch();
      const { declineNotesAvailable: _dropped, ...info } = await response.json() as Record<string, unknown>;
      await route.fulfill({ response, json: info });
    });
    const flow = await start(context);
    const { page } = flow;
    try {
      await page.getByRole('button', { name: 'Decline', exact: true }).click();
      await dialog(page).waitFor();
      expect(await add(page).count()).toBe(0);
      await page.getByRole('button', { name: 'Yes, decline', exact: true }).click();
      await expect.poll(async () => (await flow.client.get(flow.request.id)).status).toBe('denied');
      expect(flow.errors).toEqual([]);
    } finally { await flow.close(); }
  });

  it('closes when the request ends elsewhere, and says in the demo that no agent is sent the note', async () => {
    const flow = await start(await browser.newContext(phone));
    const { page } = flow;
    try {
      await page.getByRole('button', { name: 'Decline', exact: true }).click();
      await add(page).click();
      await noteBox(page).fill('Never sent');
      await fetch(`${flow.bridge.url}/api/requests/${flow.request.id}/deny`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } });
      await page.getByRole('heading', { name: 'Request declined.', exact: true }).waitFor();
      await expect.poll(() => dialog(page).count()).toBe(0);
      expect(await flow.client.get(flow.request.id)).not.toHaveProperty('declineNote');

      const demo = await (await browser.newContext(phone)).newPage();
      try {
        await demo.goto(`${flow.bridge.url}/?demo`);
        await demo.getByRole('button', { name: /Claude Code github.com/ }).click();
        await demo.getByRole('button', { name: 'Decline', exact: true }).click();
        await add(demo).click();
        await demo.getByText('Demo: no agent is sent this. Never put a password or code here.', { exact: true }).waitFor();
        await noteBox(demo).fill('Practice note');
        await demo.getByRole('button', { name: 'Decline and send note', exact: true }).click();
        await demo.getByText('Demo request declined. No agent was sent your note.', { exact: true }).waitFor();
      } finally { await demo.context().close(); }
      expect(flow.errors).toEqual([]);
    } finally { await flow.close(); }
  });
});
