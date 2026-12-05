import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createBridge } from '../src/server';

const ownerToken = 'plain-owner-secret';
const agentToken = 'plain-agent-secret';
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); });

const tunnel = { Host: 'some-words.trycloudflare.com', 'Cf-Connecting-Ip': '203.0.113.9', 'X-Forwarded-For': '203.0.113.9' };
function call(url: string, path: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const sent = httpRequest(`${url}${path}`, { headers }, response => { response.resume(); resolve(response.statusCode ?? 0); });
    sent.on('error', reject);
    sent.end();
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

describe('a phone paired without an encryption key', () => {
  it('is not served through a tunnel, where its typing would cross in the clear, but still is on loopback and a tailnet', async () => {
    const bridge = await createBridge({ ownerToken, agentToken, port: 0, browserFactory: async () => { throw new Error('No browser in this test.'); } });
    cleanup.push(() => bridge.close());
    const code = (await (await fetch(`${bridge.url}/api/pairing`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: '{}' })).json() as { code: string }).code;
    // As a page without Web Crypto pairs: a plain-HTTP tailnet address is not a secure context.
    const paired = await (await fetch(`${bridge.url}/api/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name: 'Plain' }) })).json() as { token: string; device: { e2eePublicKey?: string } };
    expect(paired.device.e2eePublicKey).toBeUndefined();
    const key = { Authorization: `Bearer ${paired.token}` };
    expect(await call(bridge.url, '/api/requests', key)).toBe(200);
    expect(await socketAuth(bridge.url, paired.token, {})).toEqual({ ready: true });
    // Through a tunnel: 403 tells the phone to pair again, 4003 that the connection must be encrypted.
    expect(await call(bridge.url, '/api/requests', { ...key, ...tunnel })).toBe(403);
    expect(await socketAuth(bridge.url, paired.token, tunnel)).toEqual({ code: 4003 });
  });
});
