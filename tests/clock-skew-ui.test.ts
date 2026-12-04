import { resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBridge } from "../packages/bridge/src/server";

const deviceKey = "keep-safe.device.v1";
const owner = "clock-owner";
const agent = "clock-agent";

describe("a computer whose clock differs from the phone's", () => {
  let browser: Browser;
  beforeAll(async () => { browser = await chromium.launch(); });
  afterAll(async () => { await browser?.close(); });

  it("shows a request as open, with the time it really has, and lets the owner approve it", { timeout: 60_000 }, async () => {
    // Twenty minutes behind, as a computer can be after sleep in a VM or WSL.
    const bridge = await createBridge({ ownerToken: owner, agentToken: agent, port: 0, staticDir: resolve("apps/web/dist"), now: () => Date.now() - 20 * 60_000 });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const call = (path: string, body: unknown, token?: string) => fetch(`${bridge.url}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }).then(response => response.json());
      const { code } = await call("/api/pairing", {}, owner) as { code: string };
      const paired = await call("/api/pair", { code, name: "Test phone" }) as { token: string; device: { id: string } };
      const request = await call("/api/requests", { agent: "Clock test", title: "Sign in to Example", url: "https://example.com/login", ttlSeconds: 600 }, agent) as { id: string };
      await context.addInitScript(({ key, value }) => { if (!localStorage.getItem(key)) localStorage.setItem(key, value); },
        { key: deviceKey, value: JSON.stringify({ version: 1, url: bridge.url, token: paired.token, device: paired.device }) });
      const page = await context.newPage();
      await page.goto(bridge.url);
      await expect.poll(() => page.getByText("Bridge connected", { exact: true }).count(), { timeout: 15_000 }).toBe(1);
      await page.getByText("Sign in to Example").first().click();
      await expect.poll(() => page.getByText(/\b(9|10):\d\d\b/).count(), { timeout: 5000 }).toBeGreaterThan(0);
      expect(await page.getByText("Expired", { exact: true }).count()).toBe(0);
      await page.getByRole("button", { name: "Approve & open" }).click();
      await expect.poll(async () => (await fetch(`${bridge.url}/api/requests/${request.id}`, { headers: { Authorization: `Bearer ${agent}` } }).then(response => response.json()) as { status: string }).status, { timeout: 10_000 }).not.toBe("pending");
    } finally {
      await context.close();
      await bridge.close();
    }
  });
});
