import { resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBridge } from "../packages/bridge/src/server";

const deviceKey = "keep-safe.device.v1";
const owner = "timeout-owner";

describe("a socket that was slow to authenticate", () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch(); });
  afterAll(async () => { await browser?.close(); });

  it("keeps the phone paired and connects again", async () => {
    const bridge = await createBridge({ ownerToken: owner, agentToken: "timeout-agent", port: 0, staticDir: resolve("apps/web/dist") });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const call = (path: string, body: unknown, token?: string) => fetch(`${bridge.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }).then(response => response.json());
      const { code } = await call("/api/pairing", {}, owner) as { code: string };
      const paired = await call("/api/pair", { code, name: "Test phone" }) as { token: string; device: { id: string; name: string; expiresAt: string } };
      await context.addInitScript(({ key, value }) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); },
        { key: deviceKey, value: JSON.stringify({ version: 1, url: bridge.url, token: paired.token, device: paired.device }) });
      const page = await context.newPage();
      // A bridge before 0.14.1 closed a slow socket with the code for a refused key.
      let first = true;
      await page.routeWebSocket(/\/ws$/, socket => {
        if (first) { first = false; socket.close({ code: 4001, reason: "Authentication timeout" }); return; }
        socket.connectToServer();
      });
      await page.goto(bridge.url);
      await expect.poll(() => page.getByText("Bridge connected", { exact: true }).count(), { timeout: 15_000 }).toBe(1);
      expect(first).toBe(false);
      expect(await page.evaluate(key => localStorage.getItem(key), deviceKey)).toContain(paired.device.id);
      expect(await page.getByText(/pairing expired or was revoked/).count()).toBe(0);
    } finally {
      await context.close();
      await bridge.close();
    }
  });
});
