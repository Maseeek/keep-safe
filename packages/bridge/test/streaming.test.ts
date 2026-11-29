import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { openBrowser } from '../src/browser';
import { createBridge } from '../src/server';
import type { RtcPeer } from '../src/webrtc';
import { BridgeClient } from '../../mcp/src/client';
import type { ServerMessage } from '../../shared/src/protocol';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); });

async function startRichScrollPage() {
  const server = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    // High-frequency textured stripes/cards make JPEG compression difference clearly measurable.
    const rows = Array.from({ length: 40 }, (_, i) =>
      `<div style="padding:18px;margin:10px;border-radius:12px;background:linear-gradient(${(i * 37) % 360}deg,#${(100 + i * 3).toString(16)}3377,#22${(120 + i * 2).toString(16)}aa);color:#fff;font:700 20px monospace;">Card #${i + 1} — Sign in verification details ${'A'.repeat(12)}</div>`,
    ).join('');
    res.end(`<!doctype html><html><body style="margin:0;background:#111;">${rows}</body></html>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    close: () => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve())),
  };
}

describe('adaptive JPEG streaming, desktop drags, and WebRTC transport (#19)', () => {
  it('delivers measurably smaller moving frames during scroll bursts than crisp settled still frames', async () => {
    const page = await startRichScrollPage();
    cleanup.push(() => page.close());
    const session = await openBrowser({ url: page.origin, allowLocalUrls: true, viewport: { width: 390, height: 720, scale: 2, touch: true } });
    cleanup.push(() => session.close());

    const movingSizes: number[] = [];
    const stop = await session.stream!(frame => {
      movingSizes.push(Buffer.from(frame.data, 'base64').length);
    });
    // Trigger scroll burst so multiple moving screencast frames are captured.
    for (let step = 0; step < 5; step++) {
      await session.input({ type: 'scroll', deltaX: 0, deltaY: 220 });
      await new Promise(r => setTimeout(r, 80));
    }
    await expect.poll(() => movingSizes.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    await stop();

    const crisp = await session.still!();
    expect(crisp).toBeDefined();
    const crispBytes = Buffer.from(crisp!.data, 'base64').length;
    const avgMovingBytes = movingSizes.reduce((sum, n) => sum + n, 0) / movingSizes.length;
    // Moving frames (~750px, q=45) are substantially smaller than the native crisp still (q=82).
    expect(avgMovingBytes).toBeLessThan(crispBytes * 0.75);
  }, 45_000);

  it('negotiates WebRTC signaling + DataChannel frame delivery and falls back cleanly when unavailable', async () => {
    const ownerToken = '1'.repeat(64);
    const agentToken = '2'.repeat(64);
    const receivedOnDataChannel: Buffer[] = [];
    let serverCallbacks: { onMessage: (raw: string | Buffer) => void } | undefined;
    let pushBrowserFrame: ((frame: { data: string; width: number; height: number; url: string }) => void) | undefined;

    const bridge = await createBridge({
      ownerToken,
      agentToken,
      port: 0,
      allowLocalUrls: true,
      browserFactory: async ({ url }) => ({
        async frame() { return { data: Buffer.from('jpeg-frame-1').toString('base64'), width: 390, height: 720, url }; },
        async stream(listener) {
          pushBrowserFrame = frame => { void listener(frame); };
          return async () => { pushBrowserFrame = undefined; };
        },
        async input() {},
        async close() {},
      }),
      rtcPeerFactory: async callbacks => {
        serverCallbacks = callbacks;
        let ready = false;
        const peer: RtcPeer = {
          get ready() { return ready; },
          async acceptOffer(sdp) {
            expect(sdp).toContain('v=0');
            ready = true;
            callbacks.onIceCandidate({ candidate: 'candidate:1 1 UDP 2122252543 127.0.0.1 54321 typ host', sdpMid: '0', sdpMLineIndex: 0 });
            return 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=keep-safe-answer\r\n';
          },
          async addIceCandidate() {},
          sendBinary(payload) { receivedOnDataChannel.push(payload); return true; },
          sendText() { return true; },
          close() { ready = false; callbacks.onClose(); },
        };
        return peer;
      },
    });
    cleanup.push(() => bridge.close());

    const agent = new BridgeClient({ url: bridge.url, token: agentToken });
    const req = await agent.create({ agent: 'RTC Agent', title: 'RTC test', url: 'https://example.com/login', ttlSeconds: 120 });
    await fetch(`${bridge.url}/api/requests/${req.id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } });

    const ws = new WebSocket(bridge.url.replace(/^http/, 'ws') + '/ws');
    cleanup.push(async () => ws.close());
    const messages: ServerMessage[] = [];
    ws.on('message', (raw, isBinary) => {
      if (!isBinary) messages.push(JSON.parse(raw.toString()) as ServerMessage);
    });
    await new Promise<void>(r => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'auth', token: ownerToken }));
    await expect.poll(() => messages.some(m => m.type === 'ready')).toBe(true);
    const ready = messages.find(m => m.type === 'ready') as Extract<ServerMessage, { type: 'ready' }>;
    expect(ready.info.webrtcAvailable).toBe(true);

    ws.send(JSON.stringify({ type: 'watch', requestId: req.id, stream: true, acks: true }));
    await expect.poll(() => pushBrowserFrame !== undefined).toBe(true);

    ws.send(JSON.stringify({ type: 'rtc-offer', requestId: req.id, sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=offer\r\n' }));
    await expect.poll(() => messages.some(m => m.type === 'rtc-answer')).toBe(true);
    await expect.poll(() => messages.some(m => m.type === 'rtc-ice')).toBe(true);

    // Subsequent streamed frames route over the WebRTC DataChannel!
    pushBrowserFrame!({ data: Buffer.from('jpeg-over-rtc').toString('base64'), width: 390, height: 720, url: 'https://example.com/login' });
    await expect.poll(() => receivedOnDataChannel.length).toBeGreaterThanOrEqual(1);
    expect(receivedOnDataChannel[0].toString('utf8')).toContain('jpeg-over-rtc');

    // DataChannel frame-ack is accepted by the bridge.
    serverCallbacks!.onMessage(JSON.stringify({ type: 'frame-ack', seq: 1 }));

    // Bridge without rtcPeerFactory returns rtc-unavailable cleanly so phone keeps WebSocket.
    const fallbackBridge = await createBridge({
      ownerToken, agentToken, port: 0, allowLocalUrls: true,
      browserFactory: async ({ url }) => ({
        async frame() { return { data: Buffer.from('jpeg-ws').toString('base64'), width: 390, height: 720, url }; },
        async input() {},
        async close() {},
      }),
    });
    cleanup.push(() => fallbackBridge.close());
    const fallbackAgent = new BridgeClient({ url: fallbackBridge.url, token: agentToken });
    const fallbackReq = await fallbackAgent.create({ agent: 'Fallback', title: 'WS fallback', url: 'https://example.com/login', ttlSeconds: 120 });
    await fetch(`${fallbackBridge.url}/api/requests/${fallbackReq.id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } });
    const ws2 = new WebSocket(fallbackBridge.url.replace(/^http/, 'ws') + '/ws');
    cleanup.push(async () => ws2.close());
    const msgs2: ServerMessage[] = [];
    ws2.on('message', raw => msgs2.push(JSON.parse(raw.toString()) as ServerMessage));
    await new Promise<void>(r => ws2.once('open', r));
    ws2.send(JSON.stringify({ type: 'auth', token: ownerToken }));
    await expect.poll(() => msgs2.some(m => m.type === 'ready')).toBe(true);
    ws2.send(JSON.stringify({ type: 'watch', requestId: fallbackReq.id }));
    await expect.poll(() => msgs2.some(m => m.type === 'frame')).toBe(true);
    ws2.send(JSON.stringify({ type: 'rtc-offer', requestId: fallbackReq.id, sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=offer\r\n' }));
    await expect.poll(() => msgs2.some(m => m.type === 'rtc-unavailable')).toBe(true);
  }, 45_000);
});
