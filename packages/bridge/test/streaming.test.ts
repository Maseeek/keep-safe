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
    // Moving frames (q=56) are substantially smaller than the native crisp JPEG still (q=88).
    expect(avgMovingBytes).toBeLessThan(crispBytes * 0.75);
  }, 45_000);

  it('streams full 3x native resolution without height clamping and settles to compact WebP stills', async () => {
    const page = await startRichScrollPage();
    cleanup.push(() => page.close());
    const ownerToken = '3'.repeat(64);
    const agentToken = '4'.repeat(64);
    const bridge = await createBridge({ ownerToken, agentToken, port: 0, allowLocalUrls: true });
    cleanup.push(() => bridge.close());

    const agent = new BridgeClient({ url: bridge.url, token: agentToken });
    const req = await agent.create({ agent: 'HiDPI Agent', title: '3x stream', url: page.origin, ttlSeconds: 120 });
    await fetch(`${bridge.url}/api/requests/${req.id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } });

    const ws = new WebSocket(bridge.url.replace(/^http/, 'ws') + '/ws');
    cleanup.push(async () => ws.close());
    const binary: Array<{ header: { seq?: number; mime?: string; width: number; height: number }; bytes: Buffer }> = [];
    let readyInfo: { webpAvailable?: boolean } | undefined;
    ws.on('message', (raw: Buffer, isBinary: boolean) => {
      if (!isBinary) {
        const msg = JSON.parse(raw.toString()) as ServerMessage;
        if (msg.type === 'ready') readyInfo = msg.info;
        return;
      }
      const len = raw.readUInt32BE(0);
      const header = JSON.parse(raw.subarray(4, 4 + len).toString()) as { seq?: number; mime?: string; width: number; height: number };
      binary.push({ header, bytes: Buffer.from(raw.subarray(4 + len)) });
      if (typeof header.seq === 'number') ws.send(JSON.stringify({ type: 'frame-ack', seq: header.seq }));
    });
    await new Promise<void>(r => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'auth', token: ownerToken }));
    await expect.poll(() => readyInfo?.webpAvailable).toBe(true);

    // 390x844 @ 3x = 1170x2532 (previously clamped at maxHeight: 2400 and scale: 2).
    ws.send(JSON.stringify({ type: 'watch', requestId: req.id, viewport: { width: 390, height: 844, scale: 3, touch: true }, stream: true, acks: true, webp: true }));

    // Initial load settles to a crisp native 3x WebP still without needing a scroll burst.
    await expect.poll(() => binary.some(f => f.header.mime === 'image/webp'), { timeout: 10_000 }).toBe(true);
    const jpegFrames = binary.filter(f => !f.header.mime);
    const webpFrame = binary.find(f => f.header.mime === 'image/webp')!;
    // Both initial frame() and the live Page.startScreencast frame must be unclamped 1170x2532.
    expect(jpegFrames.length).toBeGreaterThanOrEqual(2);
    for (const jpegFrame of jpegFrames) {
      const sof = jpegFrame.bytes.indexOf(Buffer.from([0xff, 0xc0]));
      expect(sof).toBeGreaterThan(0);
      expect(jpegFrame.bytes.readUInt16BE(sof + 5)).toBe(2532);
      expect(jpegFrame.bytes.readUInt16BE(sof + 7)).toBe(1170);
    }
    const movingJpeg = jpegFrames[1];

    // Verify WebP still magic bytes and exact 1170x2532 dimensions.
    expect(webpFrame.bytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(webpFrame.bytes.subarray(8, 12).toString('ascii')).toBe('WEBP');
    const chunk = webpFrame.bytes.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8 ') {
      expect(webpFrame.bytes.readUInt16LE(26) & 0x3fff).toBe(1170);
      expect(webpFrame.bytes.readUInt16LE(28) & 0x3fff).toBe(2532);
    } else if (chunk === 'VP8X') {
      const w = 1 + (webpFrame.bytes[24] | (webpFrame.bytes[25] << 8) | (webpFrame.bytes[26] << 16));
      const h = 1 + (webpFrame.bytes[27] | (webpFrame.bytes[28] << 8) | (webpFrame.bytes[29] << 16));
      expect(w).toBe(1170);
      expect(h).toBe(2532);
    }
    // Native 3x WebP still is significantly more compact than the 3x JPEG frame.
    expect(webpFrame.bytes.length).toBeLessThan(movingJpeg.bytes.length);
  }, 45_000);

  it('switches moving frames to compact tier when acks are slow, restores high idle tier without caret-blink loops, and preserves size on non-resizable resize', async () => {
    const ownerToken = '5'.repeat(64);
    const agentToken = '6'.repeat(64);
    const tiers: Array<'high' | 'compact'> = [];
    const inputs: Array<{ type: string }> = [];
    const errors: string[] = [];
    let pushFrame: ((frame: { data: string; width: number; height: number; url: string }) => void) | undefined;
    let stillCalls = 0;

    const bridge = await createBridge({
      ownerToken, agentToken, port: 0, allowLocalUrls: true,
      browserFactory: async ({ url }) => ({
        async frame() { return { data: Buffer.from('f0').toString('base64'), width: 390, height: 844, url }; },
        async still(opts) { stillCalls++; return { data: Buffer.from(opts?.webp ? 'RIFF0000WEBP' : 'jpeg-still').toString('base64'), mime: opts?.webp ? 'image/webp' : 'image/jpeg', width: 390, height: 844, url }; },
        setStreamQuality(mode) { tiers.push(mode); },
        async stream(listener) {
          pushFrame = frame => { void listener(frame); };
          return async () => { pushFrame = undefined; };
        },
        async input(input) { inputs.push({ type: input.type }); },
        async close() {},
      }),
    });
    cleanup.push(() => bridge.close());

    const agent = new BridgeClient({ url: bridge.url, token: agentToken });
    const req = await agent.create({ agent: 'Adaptive Agent', title: 'Adaptive tier', url: 'https://example.com/login', ttlSeconds: 120 });
    await fetch(`${bridge.url}/api/requests/${req.id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } });

    const ws = new WebSocket(bridge.url.replace(/^http/, 'ws') + '/ws');
    cleanup.push(async () => ws.close());
    const seqs: number[] = [];
    let delayAckMs = 150;
    ws.on('message', (raw: Buffer, isBinary: boolean) => {
      if (!isBinary) {
        const msg = JSON.parse(raw.toString()) as { type: string; message?: string };
        if (msg.type === 'error' && msg.message) errors.push(msg.message);
        return;
      }
      const len = raw.readUInt32BE(0);
      const header = JSON.parse(raw.subarray(4, 4 + len).toString()) as { seq?: number };
      if (typeof header.seq === 'number') {
        const seq = header.seq;
        seqs.push(seq);
        if (delayAckMs > 0) setTimeout(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'frame-ack', seq })); }, delayAckMs);
        else ws.send(JSON.stringify({ type: 'frame-ack', seq }));
      }
    });
    await new Promise<void>(r => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'auth', token: ownerToken }));
    await new Promise(r => setTimeout(r, 30));
    ws.send(JSON.stringify({ type: 'watch', requestId: req.id, stream: true, acks: true, webp: true }));
    await expect.poll(() => pushFrame !== undefined && seqs.length >= 1).toBe(true);

    // Non-resizable browser: resize must not clear entry.size on a still live stream.
    ws.send(JSON.stringify({ type: 'resize', width: 412, height: 860, scale: 3 }));
    ws.send(JSON.stringify({ type: 'click', x: 50, y: 50 }));
    await expect.poll(() => inputs.length, { timeout: 3000 }).toBe(1);
    expect(errors).toEqual([]);

    // Push slow-acked motion burst (run >= 2) -> bridge enters compact tier during motion.
    pushFrame!({ data: Buffer.from('f1').toString('base64'), width: 390, height: 844, url: 'https://example.com/login' });
    await new Promise(r => setTimeout(r, 40));
    pushFrame!({ data: Buffer.from('f2').toString('base64'), width: 390, height: 844, url: 'https://example.com/login' });
    await new Promise(r => setTimeout(r, 220));
    pushFrame!({ data: Buffer.from('f3').toString('base64'), width: 390, height: 844, url: 'https://example.com/login' });
    await new Promise(r => setTimeout(r, 40));
    pushFrame!({ data: Buffer.from('f4').toString('base64'), width: 390, height: 844, url: 'https://example.com/login' });
    await expect.poll(() => tiers.includes('compact'), { timeout: 5000 }).toBe(true);

    // After settling, still() fires and restores high tier so idle caret blinks stay crisp without WebP loops.
    await expect.poll(() => tiers.at(-1), { timeout: 5000 }).toBe('high');
    const stillsAfterSettle = stillCalls;
    const tiersAfterSettle = tiers.length;
    await new Promise(r => setTimeout(r, 1600)); // Clear recentInput window (> 1500ms).
    pushFrame!({ data: Buffer.from('caret-blink').toString('base64'), width: 390, height: 844, url: 'https://example.com/login' });
    await new Promise(r => setTimeout(r, 300));
    expect(stillCalls).toBe(stillsAfterSettle);
    expect(tiers.length).toBe(tiersAfterSettle);

    // Once link recovers (fast acks), bridge restores desiredTier='high' so a
    // subsequent motion burst stays in high tier without dropping back to compact.
    delayAckMs = 0;
    for (let i = 5; i <= 12; i++) {
      pushFrame!({ data: Buffer.from(`f${i}`).toString('base64'), width: 390, height: 844, url: 'https://example.com/login' });
      await new Promise(r => setTimeout(r, 35));
    }
    await expect.poll(() => stillCalls, { timeout: 5000 }).toBeGreaterThan(stillsAfterSettle);
    expect(tiers.at(-1)).toBe('high');
    const tiersAfterRecovery = tiers.length;
    for (let i = 13; i <= 15; i++) {
      pushFrame!({ data: Buffer.from(`f${i}`).toString('base64'), width: 390, height: 844, url: 'https://example.com/login' });
      await new Promise(r => setTimeout(r, 35));
    }
    await new Promise(r => setTimeout(r, 250));
    expect(tiers.slice(tiersAfterRecovery)).toEqual([]);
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

  it('streams compact H.264 video frames with avcC keyframes, settles to WebP stills, and honors video-reset and JPEG fallback', async () => {
    const page = await startRichScrollPage();
    cleanup.push(() => page.close());
    const ownerToken = '7'.repeat(64);
    const agentToken = '8'.repeat(64);
    const bridge = await createBridge({ ownerToken, agentToken, port: 0, allowLocalUrls: true });
    cleanup.push(() => bridge.close());

    const agent = new BridgeClient({ url: bridge.url, token: agentToken });
    const req = await agent.create({ agent: 'H264 Agent', title: 'H264 stream', url: page.origin, ttlSeconds: 120 });
    await fetch(`${bridge.url}/api/requests/${req.id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } });

    const ws = new WebSocket(bridge.url.replace(/^http/, 'ws') + '/ws');
    cleanup.push(async () => ws.close());
    type BinFrame = { header: { seq?: number; mime?: string; key?: boolean; avcC?: string; codedWidth?: number; codedHeight?: number }; bytes: Buffer };
    const binary: BinFrame[] = [];
    let readyInfo: { h264Available?: boolean } | undefined;
    ws.on('message', (raw: Buffer, isBinary: boolean) => {
      if (!isBinary) {
        const msg = JSON.parse(raw.toString()) as ServerMessage;
        if (msg.type === 'ready') readyInfo = msg.info;
        return;
      }
      const len = raw.readUInt32BE(0);
      const header = JSON.parse(raw.subarray(4, 4 + len).toString()) as BinFrame['header'];
      binary.push({ header, bytes: Buffer.from(raw.subarray(4 + len)) });
      if (typeof header.seq === 'number') ws.send(JSON.stringify({ type: 'frame-ack', seq: header.seq }));
    });
    await new Promise<void>(r => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'auth', token: ownerToken }));
    await expect.poll(() => readyInfo !== undefined).toBe(true);
    if (!readyInfo?.h264Available) return; // Skip gracefully if host lacks ffmpeg + libx264.

    ws.send(JSON.stringify({ type: 'watch', requestId: req.id, viewport: { width: 390, height: 844, scale: 3, touch: true }, stream: true, acks: true, webp: true, h264: true }));

    // Initial JPEG renders immediately without spawning an encoder on a static page.
    await expect.poll(() => binary.some(f => !f.header.mime), { timeout: 10_000 }).toBe(true);
    const initialJpeg = binary.find(f => !f.header.mime)!;

    // Scroll burst activates H.264 (avcC IDR keyframe at 2x Retina moving density)
    // and emits tiny delta P-frames (much smaller than full 3x JPEG frames).
    for (let step = 0; step < 8; step++) {
      ws.send(JSON.stringify({ type: 'scroll', deltaX: 0, deltaY: 160, x: 195, y: 400 }));
      await new Promise(r => setTimeout(r, 45));
    }
    await expect.poll(() => binary.some(f => f.header.mime === 'video/h264' && f.header.key === true), { timeout: 10_000 }).toBe(true);
    const firstKey = binary.find(f => f.header.mime === 'video/h264' && f.header.key === true)!;
    expect(firstKey.header.avcC).toBeTruthy();
    expect(firstKey.header.codedWidth).toBe(780);
    expect(firstKey.header.codedHeight).toBe(1688);

    await expect.poll(() => binary.filter(f => f.header.mime === 'video/h264' && !f.header.key).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
    const deltas = binary.filter(f => f.header.mime === 'video/h264' && !f.header.key);
    const avgDeltaBytes = deltas.reduce((s, f) => s + f.bytes.length, 0) / deltas.length;
    expect(avgDeltaBytes).toBeLessThan(initialJpeg.bytes.length * 0.25);

    const afterScroll = binary.length;
    // Once quiet, crisp settled WebP still arrives after H.264 motion at full 3x resolution.
    await expect.poll(() => binary.slice(afterScroll).some(f => f.header.mime === 'image/webp'), { timeout: 10_000 }).toBe(true);

    // video-reset forces a fresh H.264 IDR keyframe with avcC on the next repaint.
    const keysBeforeReset = binary.filter(f => f.header.mime === 'video/h264' && f.header.key === true).length;
    ws.send(JSON.stringify({ type: 'video-reset' }));
    ws.send(JSON.stringify({ type: 'scroll', deltaX: 0, deltaY: 120, x: 195, y: 400 }));
    await expect.poll(() => binary.filter(f => f.header.mime === 'video/h264' && f.header.key === true).length, { timeout: 10_000 }).toBeGreaterThan(keysBeforeReset);

    // video-reset with fallback:true cleanly switches subsequent frames back to JPEG.
    const countBeforeFallback = binary.length;
    ws.send(JSON.stringify({ type: 'video-reset', fallback: true }));
    await expect.poll(() => binary.slice(countBeforeFallback).some(f => !f.header.mime), { timeout: 10_000 }).toBe(true);
    const countAfterImmediate = binary.length;
    ws.send(JSON.stringify({ type: 'scroll', deltaX: 0, deltaY: 120, x: 195, y: 400 }));
    await expect.poll(() => binary.slice(countAfterImmediate).some(f => !f.header.mime), { timeout: 10_000 }).toBe(true);
    expect(binary.slice(countAfterImmediate).some(f => f.header.mime === 'video/h264')).toBe(false);
  }, 45_000);
});
