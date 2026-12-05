import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createBridge } from '../src/server';

const ownerToken = 'owner-key-owner-secret';
const agentToken = 'owner-key-agent-secret';
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); });

async function start() {
  const bridge = await createBridge({ ownerToken, agentToken, port: 0, browserFactory: async () => { throw new Error('No browser in this test.'); } });
  cleanup.push(() => bridge.close());
  return bridge;
}
/** A request with headers fetch will not set, such as Host, as a tunnel would deliver it. */
function call(url: string, path: string, headers: Record<string, string>, body?: string) {
  return new Promise<number>((resolve, reject) => {
    const sent = httpRequest(`${url}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) } }, response => { response.resume(); resolve(response.statusCode ?? 0); });
    sent.on('error', reject);
    sent.end(body);
  });
}
function socketAuth(url: string, token: string, headers: Record<string, string>) {
  return new Promise<{ code?: number; ready?: boolean }>(resolve => {
    const socket = new WebSocket(url.replace('http:', 'ws:') + '/ws', { headers });
    cleanup.push(async () => { socket.terminate(); });
    socket.once('open', () => socket.send(JSON.stringify({ type: 'auth', token })));
    socket.once('message', raw => { if ((JSON.parse(String(raw)) as { type: string }).type === 'ready') resolve({ ready: true }); });
    socket.once('close', code => resolve({ code }));
  });
}

describe('the owner key', () => {
  it('works only on this computer, never through a tunnel, Tailscale Serve or a proxy', async () => {
    const bridge = await start();
    const owner = { Authorization: `Bearer ${ownerToken}` };
    expect(await call(bridge.url, '/api/info', owner)).toBe(200);
    expect(await call(bridge.url, '/api/info', { ...owner, Host: `localhost:${bridge.port}` })).toBe(200);
    expect(await call(bridge.url, '/api/pairing', owner, '{}')).toBe(201);
    // As a Cloudflare tunnel delivers a request: from loopback, with the public name and its own headers.
    for (const headers of <Array<Record<string, string>>>[
      { Host: 'some-words.trycloudflare.com' },
      { 'Cf-Connecting-Ip': '203.0.113.9' },
      { 'X-Forwarded-For': '203.0.113.9' },
      { Forwarded: 'for=203.0.113.9' },
      { 'Tailscale-User-Login': 'someone@example.com' },
      { Host: 'desk.tail1234.ts.net' },
    ]) {
      expect(await call(bridge.url, '/api/info', { ...owner, ...headers })).toBe(403);
      expect(await call(bridge.url, '/api/pairing', { ...owner, ...headers }, '{}')).toBe(403);
      expect(await socketAuth(bridge.url, ownerToken, headers)).toEqual({ code: 4001 });
    }
    expect(await socketAuth(bridge.url, ownerToken, {})).toEqual({ ready: true });
  });
});

describe('the agent key', () => {
  it('works only on this computer, where the browser it is handed back is', async () => {
    const bridge = await start();
    const agent = { Authorization: `Bearer ${agentToken}` };
    const request = JSON.stringify({ agent: 'Leaked key', title: 'Sign in', url: 'https://example.com/login' });
    expect(await call(bridge.url, '/api/status', agent)).toBe(200);
    expect(await call(bridge.url, '/api/status', { ...agent, Host: `localhost:${bridge.port}` })).toBe(200);
    for (const headers of <Array<Record<string, string>>>[
      { Host: 'some-words.trycloudflare.com', 'Cf-Connecting-Ip': '203.0.113.9' },
      { 'X-Forwarded-For': '203.0.113.9' },
      { Host: 'desk.tail1234.ts.net', 'Tailscale-User-Login': 'someone@example.com' },
    ]) {
      expect(await call(bridge.url, '/api/status', { ...agent, ...headers })).toBe(403);
      // A copy of the key cannot put a sign-in request on the owner's phone.
      expect(await call(bridge.url, '/api/requests', { ...agent, ...headers }, request)).toBe(403);
    }
  });
});
