import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import {
  deriveE2eeSession,
  E2EE_VERSION,
  generateE2eeKeyPair,
  generateEphemeralKeyPair,
  isEncryptedBinaryFrame,
  randomNonce,
} from '../../shared/src/e2ee';
import { createBridge } from '../src/server';
import { BridgeClient } from '../../mcp/src/client';
import type { BridgeInfo, DevicePairResult, PairingCode, ServerMessage } from '../../shared/src/protocol';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); });

/** A transparent WebSocket MITM/tunnel observer that records every wire frame in both directions. */
async function startObservingProxy(targetWsUrl: string) {
  const observedClientToServer: Array<{ data: Buffer; isBinary: boolean }> = [];
  const observedServerToClient: Array<{ data: Buffer; isBinary: boolean }> = [];
  const httpServer = createServer();
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  wss.on('connection', clientWs => {
    const upstream = new WebSocket(targetWsUrl);
    const queued: Array<{ data: Buffer; isBinary: boolean }> = [];
    upstream.on('open', () => {
      for (const item of queued.splice(0)) upstream.send(item.data, { binary: item.isBinary });
    });
    clientWs.on('message', (data, isBinary) => {
      const buf = Buffer.from(data as Buffer);
      observedClientToServer.push({ data: buf, isBinary });
      if (upstream.readyState === WebSocket.OPEN) upstream.send(buf, { binary: isBinary });
      else queued.push({ data: buf, isBinary });
    });
    upstream.on('message', (data, isBinary) => {
      const buf = Buffer.from(data as Buffer);
      observedServerToClient.push({ data: buf, isBinary });
      if (clientWs.readyState === WebSocket.OPEN) clientWs.send(buf, { binary: isBinary });
    });
    clientWs.on('close', (code) => { if (upstream.readyState === WebSocket.OPEN) upstream.close(code >= 1000 && code < 5000 ? code : 1000); });
    upstream.on('close', (code) => { if (clientWs.readyState === WebSocket.OPEN) clientWs.close(code >= 1000 && code < 5000 ? code : 1000); });
  });
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const port = (httpServer.address() as AddressInfo).port;
  return {
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    observedClientToServer,
    observedServerToClient,
    close: () => new Promise<void>(resolve => { wss.close(() => httpServer.close(() => resolve())); }),
  };
}

describe('WebSocket end-to-end encryption (#18)', () => {
  it('encrypts/decrypts JSON and binary frames and rejects replays, tampering, direction swaps, and key mismatches', async () => {
    const bridgeKeys = await generateE2eeKeyPair();
    const deviceKeys = await generateE2eeKeyPair();
    const wrongKeys = await generateE2eeKeyPair();
    const clientEphem = await generateEphemeralKeyPair();
    const serverEphem = await generateEphemeralKeyPair();
    const clientNonce = randomNonce();
    const serverNonce = randomNonce();

    const client = await deriveE2eeSession({
      role: 'client',
      deviceId: 'dev-1',
      localStaticPrivate: deviceKeys.privateKey,
      remoteStaticPublic: bridgeKeys.publicKey,
      localEphemeralPrivate: clientEphem.privateKey,
      remoteEphemeralPublic: serverEphem.publicKey,
      bridgePublicKey: bridgeKeys.publicKey,
      devicePublicKey: deviceKeys.publicKey,
      clientNonce,
      serverNonce,
    });
    const server = await deriveE2eeSession({
      role: 'server',
      deviceId: 'dev-1',
      localStaticPrivate: bridgeKeys.privateKey,
      remoteStaticPublic: deviceKeys.publicKey,
      localEphemeralPrivate: serverEphem.privateKey,
      remoteEphemeralPublic: clientEphem.publicKey,
      bridgePublicKey: bridgeKeys.publicKey,
      devicePublicKey: deviceKeys.publicKey,
      clientNonce,
      serverNonce,
    });
    const attacker = await deriveE2eeSession({
      role: 'server',
      deviceId: 'dev-1',
      localStaticPrivate: wrongKeys.privateKey,
      remoteStaticPublic: deviceKeys.publicKey,
      localEphemeralPrivate: serverEphem.privateKey,
      remoteEphemeralPublic: clientEphem.publicKey,
      bridgePublicKey: wrongKeys.publicKey,
      devicePublicKey: deviceKeys.publicKey,
      clientNonce,
      serverNonce,
    });

    // 1) JSON round-trip
    const secretText = 'SuperSecretPassword!99';
    const wireJson = await client.encryptJson({ type: 'text', text: secretText });
    expect(wireJson).not.toContain(secretText);
    const parsedWire = JSON.parse(wireJson) as { type: string; v: number; seq: number; ct: string };
    expect(parsedWire.type).toBe('enc');
    expect(parsedWire.seq).toBe(1);
    expect(await server.decryptJson(parsedWire)).toEqual({ type: 'text', text: secretText });

    // 2) Replay rejected
    await expect(server.decryptJson(parsedWire)).rejects.toThrow(/replayed|Rejected/i);

    // 3) Key mismatch rejected
    await expect(attacker.decryptJson(parsedWire)).rejects.toThrow();

    // 4) Direction swap rejected (client cannot decrypt its own c2s packet as s2c)
    await expect(client.decryptJson(parsedWire)).rejects.toThrow();

    // 5) Tampered ciphertext rejected (and does not advance recvSeq)
    const wire2 = JSON.parse(await client.encryptJson({ type: 'key', key: 'Enter' })) as { type: string; v: number; seq: number; ct: string };
    const tamperedBytes = Buffer.from(wire2.ct, 'base64');
    tamperedBytes[0] ^= 0xff;
    await expect(server.decryptJson({ ...wire2, ct: tamperedBytes.toString('base64') })).rejects.toThrow();
    // Genuine seq=2 still works after rejecting tampered seq=2!
    expect(await server.decryptJson(wire2)).toEqual({ type: 'key', key: 'Enter' });

    // 6) Binary frame round-trip + tamper + replay rejection (including multi-part sync encryption)
    const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('binary-frame-pixels')]);
    const encBin = await server.encryptBinary(fakeJpeg);
    expect(isEncryptedBinaryFrame(encBin)).toBe(true);
    expect(Buffer.from(encBin).includes(Buffer.from('binary-frame-pixels'))).toBe(false);
    expect(Buffer.from(encBin).includes(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(false);
    expect(Buffer.from(await client.decryptBinary(encBin))).toEqual(fakeJpeg);
    await expect(client.decryptBinary(encBin)).rejects.toThrow(/replayed/i);

    if (server.encryptBinaryPartsSync) {
      const lenBuf = Buffer.alloc(4);
      const hdr = Buffer.from(JSON.stringify({ type: 'frame', mime: 'video/h264', key: true }));
      lenBuf.writeUInt32BE(hdr.length, 0);
      const nal = Buffer.from([0, 0, 0, 4, 0x65, 0x88, 0x84, 0x21]);
      const encParts = server.encryptBinaryPartsSync([lenBuf, hdr, nal]);
      expect(isEncryptedBinaryFrame(encParts)).toBe(true);
      expect(Buffer.from(encParts).includes(Buffer.from('video/h264'))).toBe(false);
      expect(Buffer.from(await client.decryptBinary(encParts))).toEqual(Buffer.concat([lenBuf, hdr, nal]));
    }
  });

  it('keeps typed credentials and binary JPEG frames completely encrypted on the wire and rejects downgrades, replays, and key mismatches', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keep-safe-e2ee-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const ownerToken = 'e'.repeat(64);
    const agentToken = 'f'.repeat(64);
    const receivedInputs: Array<{ type: string; text?: string }> = [];
    const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('REAL_SCREENSHOT_BYTES_SECRET_URL')]);

    const bridge = await createBridge({
      ownerToken,
      agentToken,
      port: 0,
      allowLocalUrls: true,
      devicesFile: join(dir, 'devices.json'),
      browserFactory: async ({ url }) => ({
        async frame() { return { data: fakeJpeg.toString('base64'), width: 390, height: 720, url }; },
        async input(msg) { receivedInputs.push({ type: msg.type, ...(typeof msg.text === 'string' ? { text: msg.text } : {}) }); },
        async close() {},
      }),
    });
    cleanup.push(() => bridge.close());

    // Pair a phone with a pinned E2EE keypair (public key sent in POST /api/pair body, never in URL/QR).
    const inviteRes = await fetch(`${bridge.url}/api/pairing`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } });
    expect(inviteRes.status).toBe(201);
    const invite = await inviteRes.json() as PairingCode;
    expect(invite.link).not.toContain(ownerToken);

    const phoneKeys = await generateE2eeKeyPair();
    const pairRes = await fetch(`${bridge.url}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: invite.code, name: 'Pixel 7 E2EE', e2eePublicKey: phoneKeys.publicKey }),
    });
    expect(pairRes.status).toBe(201);
    const paired = await pairRes.json() as DevicePairResult & { info: BridgeInfo };
    expect(paired.info.e2eePublicKey).toBeTruthy();
    expect(paired.device.e2eePublicKey).toBe(phoneKeys.publicKey);

    // Create & approve a login request.
    const agent = new BridgeClient({ url: bridge.url, token: agentToken });
    const req = await agent.create({ agent: 'E2EE Agent', title: 'Private Login', url: 'https://secret-bank.example/login', ttlSeconds: 120 });
    expect((await fetch(`${bridge.url}/api/requests/${req.id}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${paired.token}` } })).status).toBe(200);

    // 1) Connect through an observing proxy and complete an E2EE session!
    const proxy = await startObservingProxy(bridge.url.replace(/^http/, 'ws') + '/ws');
    cleanup.push(() => proxy.close());

    // Keys first: a socket that opens while they are generated opens unheard.
    const clientEphem = await generateEphemeralKeyPair();
    const clientNonce = randomNonce();
    const ws = new WebSocket(proxy.wsUrl);
    cleanup.push(async () => ws.close());
    let session: Awaited<ReturnType<typeof deriveE2eeSession>> | undefined;
    const decodedMessages: ServerMessage[] = [];
    const decodedBinaryFrames: Buffer[] = [];
    let recvChain = Promise.resolve();

    ws.on('message', (raw, isBinary) => {
      const buf = Buffer.from(raw as Buffer);
      recvChain = recvChain.then(async () => {
        if (!session) {
          const hello = JSON.parse(buf.toString()) as { type: string; version: number; ephemeralPublicKey: string; nonce: string };
          expect(hello.type).toBe('e2ee-ready');
          session = await deriveE2eeSession({
            role: 'client',
            deviceId: paired.device.id,
            localStaticPrivate: phoneKeys.privateKey,
            remoteStaticPublic: paired.info.e2eePublicKey!,
            localEphemeralPrivate: clientEphem.privateKey,
            remoteEphemeralPublic: hello.ephemeralPublicKey,
            bridgePublicKey: paired.info.e2eePublicKey!,
            devicePublicKey: phoneKeys.publicKey,
            clientNonce,
            serverNonce: hello.nonce,
          });
          return;
        }
        if (isBinary) {
          const plain = await session.decryptBinary(buf);
          decodedBinaryFrames.push(Buffer.from(plain));
          return;
        }
        const plain = await session.decryptJson(JSON.parse(buf.toString())) as ServerMessage;
        decodedMessages.push(plain);
      });
    });

    await new Promise<void>(r => ws.once('open', r));
    ws.send(JSON.stringify({
      type: 'auth',
      token: paired.token,
      e2ee: { version: E2EE_VERSION, publicKey: phoneKeys.publicKey, ephemeralPublicKey: clientEphem.publicKey, nonce: clientNonce },
    }));

    await expect.poll(() => decodedMessages.some(m => m.type === 'ready')).toBe(true);
    ws.send(await session!.encryptJson({ type: 'watch', requestId: req.id, stream: true, acks: true }));
    await expect.poll(() => decodedBinaryFrames.length).toBeGreaterThanOrEqual(1);

    const typedSecret = 'MyTopSecretPassphrase!2026';
    const encryptedTextMsg = await session!.encryptJson({ type: 'text', text: typedSecret });
    ws.send(encryptedTextMsg);
    await expect.poll(() => receivedInputs.some(i => i.text === typedSecret)).toBe(true);

    // Verify wire observer saw ZERO plaintext credentials, URLs, or JPEG headers!
    const allC2S = proxy.observedClientToServer.map(m => m.data.toString('utf8')).join('\n');
    const allS2C = Buffer.concat(proxy.observedServerToClient.map(m => m.data));
    expect(allC2S).not.toContain(typedSecret);
    expect(allC2S).not.toContain('watch');
    expect(allS2C.includes(Buffer.from('REAL_SCREENSHOT_BYTES_SECRET_URL'))).toBe(false);
    expect(allS2C.includes(Buffer.from('secret-bank.example'))).toBe(false);
    expect(allS2C.includes(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(false);
    // Decrypted binary frame DID recover the exact JPEG!
    expect(decodedBinaryFrames[0].includes(Buffer.from('REAL_SCREENSHOT_BYTES_SECRET_URL'))).toBe(true);

    // 2) Replaying the captured encrypted `text` message closes the connection with 4003 and never reaches the browser!
    const closedOnReplay = new Promise<number>(resolve => ws.once('close', code => resolve(code)));
    ws.send(encryptedTextMsg);
    expect(await closedOnReplay).toBe(4003);
    expect(receivedInputs.filter(i => i.text === typedSecret)).toHaveLength(1);

    // 3) Downgrade attack: pinned E2EE device attempting plaintext auth is rejected with 4003!
    const downgradeWs = new WebSocket(bridge.url.replace(/^http/, 'ws') + '/ws');
    cleanup.push(async () => downgradeWs.close());
    const downgradeClosed = new Promise<number>(resolve => downgradeWs.once('close', code => resolve(code)));
    await new Promise<void>(r => downgradeWs.once('open', r));
    downgradeWs.send(JSON.stringify({ type: 'auth', token: paired.token }));
    expect(await downgradeClosed).toBe(4003);

    // 4) Key mismatch attack: different public key for the paired device is rejected with 4003!
    const wrongDeviceKeys = await generateE2eeKeyPair();
    const mismatchWs = new WebSocket(bridge.url.replace(/^http/, 'ws') + '/ws');
    cleanup.push(async () => mismatchWs.close());
    const mismatchClosed = new Promise<number>(resolve => mismatchWs.once('close', code => resolve(code)));
    await new Promise<void>(r => mismatchWs.once('open', r));
    mismatchWs.send(JSON.stringify({
      type: 'auth',
      token: paired.token,
      e2ee: { version: E2EE_VERSION, publicKey: wrongDeviceKeys.publicKey, ephemeralPublicKey: clientEphem.publicKey, nonce: randomNonce() },
    }));
    expect(await mismatchClosed).toBe(4003);
  }, 45_000);
});
