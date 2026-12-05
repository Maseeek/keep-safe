import { resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBridge } from "../packages/bridge/src/server";

const deviceKey = "keep-safe.device.v1";
const owner = "offline-owner";
const agent = "offline-agent";
const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

describe("a request opened while the phone's socket is down", () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch(); });
  afterAll(async () => { await browser?.close(); });

  async function setup(refuse: (socket: { close(options?: { code?: number; reason?: string }): Promise<void> }) => void) {
    const bridge = await createBridge({ ownerToken: owner, agentToken: agent, port: 0, staticDir: resolve("apps/web/dist") });
    const context = await browser.newContext(phone);
    const call = (path: string, body: unknown, token?: string) => fetch(`${bridge.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }).then(response => response.json());
    const { code } = await call("/api/pairing", {}, owner) as { code: string };
    const paired = await call("/api/pair", { code, name: "Test phone" }) as { token: string; device: { id: string; name: string; expiresAt: string } };
    await call("/api/requests", { agent: "Claude", title: "Sign in to Example", url: "https://example.com/login" }, agent);
    await context.addInitScript(({ key, value }) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); },
      { key: deviceKey, value: JSON.stringify({ version: 1, url: bridge.url, token: paired.token, device: paired.device }) });
    const page = await context.newPage();
    const state = { allow: false, attempts: 0 };
    await page.routeWebSocket(/\/ws$/, socket => {
      state.attempts += 1;
      if (state.allow) socket.connectToServer();
      else refuse(socket);
    });
    await page.goto(bridge.url);
    // The request list still arrives over HTTP, so the request can be opened.
    await page.getByText("Sign in to Example").first().click();
    return { bridge, context, page, state };
  }

  it("says beside Approve why it is off, and Try again connects at once", async () => {
    const { bridge, context, page, state } = await setup(socket => { void socket.close({ code: 1011, reason: "down" }); });
    try {
      const approve = page.getByRole("button", { name: /Approve & open/ });
      await approve.waitFor();
      expect(await approve.isDisabled()).toBe(true);
      const hint = page.locator(".session-offline");
      await hint.waitFor();
      expect(await hint.innerText()).toMatch(/computer/i);
      // The hint sits next to the button, in view, not only in a banner scrolled away.
      expect(await hint.isVisible()).toBe(true);
      // Let a few attempts fail so the next automatic one is seconds away.
      await expect.poll(() => state.attempts, { timeout: 15_000 }).toBeGreaterThanOrEqual(3);
      state.allow = true;
      const before = state.attempts;
      await page.getByRole("button", { name: "Try again", exact: true }).click();
      await expect.poll(() => approve.isDisabled(), { timeout: 2_500 }).toBe(false);
      expect(state.attempts).toBe(before + 1);
      expect(await hint.count()).toBe(0);
    } finally {
      await context.close();
      await bridge.close();
    }
  }, 60_000);

  it("names a key store that would not open instead of blaming the computer", async () => {
    const { bridge, context, page } = await setup(socket => { void socket.close({ code: 4000, reason: "Encrypted channel setup failed" }); });
    try {
      const hint = page.locator(".session-offline");
      await expect.poll(async () => await hint.count() ? hint.innerText() : "", { timeout: 10_000 }).toContain("could not open its keys");
    } finally {
      await context.close();
      await bridge.close();
    }
  }, 60_000);
});
