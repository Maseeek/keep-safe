import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createBridge, type BridgeOptions } from '../src/server';
import { deriveE2eeSession, E2EE_VERSION, generateE2eeKeyPair, generateEphemeralKeyPair, openPairingSecret, randomNonce, type E2eeKeyPairData } from '../../shared/src/e2ee';
import { formatRequestProof, requestProofMessage, socketProofMessage } from '../../shared/src/request-proof';

const ownerToken = 'proof-owner-secret';
const agentToken = 'proof-agent-secret';
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close().catch(() => {}); });

async function start(options: Partial<BridgeOptions> = {}) {
  let clock = Date.now();
  const bridge = await createBridge({ ownerToken, agentToken, port: 0, now: () => clock, browserFactory: async () => ({ cdpUrl: 'http://127.0.0.1:9333', frame: async () => ({ data: 'aW1hZ2U=', width: 390, height: 720, url: 'https://login.example.com/' }), input: async () => undefined, close: async () => {} }), ...options });
  cleanup.push(() => bridge.close());
  const send = async (path: string, init: { method?: string; body?: string; authorization?: string } = {}) => {
    const response = await fetch(`${bridge.url}${path}`, { method: init.method ?? (init.body === undefined ? 'GET' : 'POST'), headers: { ...(init.authorization ? { Authorization: init.authorization } : {}), ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(init.body === undefined ? {} : { body: init.body }) });
    return { status: response.status, data: await response.json().catch(() => ({})) as Record<string, any> };
  };
  const code = async () => (await send('/api/pairing', { body: '{}', authorization: `Bearer ${ownerToken}` })).data.code as string;
  return { ...bridge, send, code, advance(milliseconds: number) { clock += milliseconds; }, now: () => clock };
}
type Bridge = Awaited<ReturnType<typeof start>>;

/** A phone as the app is: its own encryption keys, and its key sealed to it. */
async function pairPhone(bridge: Bridge) {
  const keys = await generateE2eeKeyPair();
  const code = await bridge.code();
  const paired = await bridge.send('/api/pair', { body: JSON.stringify({ code, name: 'Pixel', e2eePublicKey: keys.publicKey, sealed: true }) });
  expect(paired.status).toBe(201);
  const id = paired.data.device.id as string;
  const token = await openPairingSecret({ localStaticPrivate: keys.privateKey, remoteStaticPublic: bridge.info.e2eePublicKey!, bridgePublicKey: bridge.info.e2eePublicKey!, devicePublicKey: keys.publicKey, deviceId: id, code }, paired.data.sealedToken);
  return { id, token, keys };
}
const digestOf = (token: string) => createHash('sha256').update(token).digest();
function sign(phone: { id: string; token: string }, method: string, path: string, body = '', time = Date.now(), nonce = randomBytes(16).toString('base64url')) {
  const bodyHash = createHash('sha256').update(body).digest('hex');
  const signature = createHmac('sha256', digestOf(phone.token)).update(requestProofMessage(method, path, time, nonce, bodyHash)).digest('hex');
  return formatRequestProof({ deviceId: phone.id, time, nonce, signature });
}

/** Opens a socket as the app does, with a proof or with the key, and completes the encrypted handshake. */
async function openSocket(bridge: Bridge, phone: { id: string; token: string; keys: E2eeKeyPairData }, mode: 'proof' | 'token', reuse?: { ephemeral: Awaited<ReturnType<typeof generateEphemeralKeyPair>>; nonce: string }) {
  const ephemeral = reuse?.ephemeral ?? await generateEphemeralKeyPair();
  const nonce = reuse?.nonce ?? randomNonce();
  const hello = { version: E2EE_VERSION, publicKey: phone.keys.publicKey, ephemeralPublicKey: ephemeral.publicKey, nonce };
  const proof = createHmac('sha256', digestOf(phone.token)).update(socketProofMessage(phone.id, hello.publicKey, hello.ephemeralPublicKey, hello.nonce)).digest('hex');
  const socket = new WebSocket(bridge.url.replace('http:', 'ws:') + '/ws');
  cleanup.push(async () => { socket.terminate(); });
  const sent: string[] = [];
  const result = new Promise<{ ready?: Record<string, unknown>; closed?: number }>(resolve => {
    socket.once('close', code => resolve({ closed: code }));
    // The bridge sends its half of the handshake and `ready` together.
    let queue = Promise.resolve();
    let session: Awaited<ReturnType<typeof deriveE2eeSession>> | undefined;
    socket.on('message', raw => {
      queue = queue.then(async () => {
        const message = JSON.parse(String(raw)) as { type: string; ephemeralPublicKey: string; nonce: string };
        if (session) { resolve({ ready: await session.decryptJson(message) as Record<string, unknown> }); return; }
        if (message.type !== 'e2ee-ready') { resolve({}); return; }
        session = await deriveE2eeSession({ role: 'client', deviceId: phone.id, localStaticPrivate: phone.keys.privateKey, remoteStaticPublic: bridge.info.e2eePublicKey!, localEphemeralPrivate: ephemeral.privateKey, remoteEphemeralPublic: message.ephemeralPublicKey, bridgePublicKey: bridge.info.e2eePublicKey!, devicePublicKey: phone.keys.publicKey, clientNonce: nonce, serverNonce: message.nonce });
      });
    });
  });
  await new Promise<void>((resolve, reject) => { socket.once('open', () => resolve()); socket.once('error', reject); });
  const auth = JSON.stringify({ type: 'auth', ...(mode === 'proof' ? { device: phone.id, proof } : { token: phone.token }), e2ee: hello });
  sent.push(auth);
  socket.send(auth);
  return { ...await result, sent, ephemeral, nonce };
}

describe('signed phone requests', () => {
  it('takes a signed request once, for that method, path and body, and never the key itself from a phone that signs', async () => {
    const bridge = await start();
    const phone = await pairPhone(bridge);
    // The key itself is refused as a bearer token, with a status an older page does not take as unpairing.
    const bearer = await bridge.send('/api/requests', { authorization: `Bearer ${phone.token}` });
    expect(bearer.status).toBe(426);
    const header = sign(phone, 'GET', '/api/requests', '', bridge.now());
    expect((await bridge.send('/api/requests', { authorization: header })).status).toBe(200);
    // A copy of the same request, as a tunnel could replay it.
    expect((await bridge.send('/api/requests', { authorization: header })).status).toBe(409);
    // The proof covers the path, the method and the body.
    expect((await bridge.send('/api/devices', { authorization: sign(phone, 'GET', '/api/requests', '', bridge.now()) })).status).toBe(401);
    const clear = sign(phone, 'POST', '/api/history/clear', JSON.stringify({ confirm: true }), bridge.now());
    expect((await bridge.send('/api/history/clear', { body: JSON.stringify({ confirm: false }), authorization: clear })).status).toBe(401);
    expect((await bridge.send('/api/history/clear', { body: JSON.stringify({ confirm: true }), authorization: sign(phone, 'POST', '/api/history/clear', JSON.stringify({ confirm: true }), bridge.now()) })).status).toBe(200);
    // Someone without the key cannot sign, and an unknown phone is nobody.
    expect((await bridge.send('/api/requests', { authorization: sign({ id: phone.id, token: 'f'.repeat(64) }, 'GET', '/api/requests', '', bridge.now()) })).status).toBe(401);
    expect((await bridge.send('/api/requests', { authorization: sign({ id: crypto.randomUUID(), token: phone.token }, 'GET', '/api/requests', '', bridge.now()) })).status).toBe(401);
    expect((await bridge.send('/api/requests', { authorization: 'KeepSafe-Proof nonsense' })).status).toBe(401);
    // A phone still cannot do what only the owner key on the computer can.
    expect((await bridge.send('/api/pairing', { body: '{}', authorization: sign(phone, 'POST', '/api/pairing', '{}', bridge.now()) })).status).toBe(403);
  });

  it('tells a phone that proved itself the computer\'s time when its clock is off', async () => {
    const bridge = await start();
    const phone = await pairPhone(bridge);
    bridge.advance(10 * 60_000);
    const late = await bridge.send('/api/requests', { authorization: sign(phone, 'GET', '/api/requests', '', bridge.now() - 10 * 60_000) });
    expect(late.status).toBe(401);
    expect(late.data).toMatchObject({ proof: 'clock', now: new Date(bridge.now()).toISOString() });
    expect((await bridge.send('/api/requests', { authorization: sign(phone, 'GET', '/api/requests', '', Date.parse(late.data.now)) })).status).toBe(200);
    // Nobody else learns it.
    const stranger = await bridge.send('/api/requests', { authorization: sign({ id: phone.id, token: 'e'.repeat(64) }, 'GET', '/api/requests', '', 0) });
    expect(stranger.status).toBe(401);
    expect(stranger.data.now).toBeUndefined();
  });

  it('stops taking an older phone\'s key as a bearer token once it signs, and remembers that', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keep-safe-proofs-'));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const devicesFile = join(directory, 'devices.json');
    const e2ee = await generateE2eeKeyPair();
    const bridge = await start({ devicesFile, e2ee });
    // Paired by a page from before sealing: its key travelled, and still works.
    const legacy = await bridge.send('/api/pair', { body: JSON.stringify({ code: await bridge.code(), name: 'Older' }) });
    const phone = { id: legacy.data.device.id as string, token: legacy.data.token as string };
    expect((await bridge.send('/api/requests', { authorization: `Bearer ${phone.token}` })).status).toBe(200);
    expect((await bridge.send('/api/requests', { authorization: sign(phone, 'GET', '/api/requests', '', bridge.now()) })).status).toBe(200);
    expect((await bridge.send('/api/requests', { authorization: `Bearer ${phone.token}` })).status).toBe(426);
    await bridge.close();
    expect(JSON.parse(await readFile(devicesFile, 'utf8')).devices[0]).toMatchObject({ id: phone.id, proofs: true });
    const again = await start({ devicesFile, e2ee });
    expect((await again.send('/api/requests', { authorization: `Bearer ${phone.token}` })).status).toBe(426);
    expect((await again.send('/api/requests', { authorization: sign(phone, 'GET', '/api/requests', '', again.now()) })).status).toBe(200);
  });

  it('opens an encrypted socket with a proof bound to the handshake, once, and never needs the key', async () => {
    const bridge = await start();
    const phone = await pairPhone(bridge);
    const opened = await openSocket(bridge, phone, 'proof');
    expect(opened.ready).toMatchObject({ type: 'ready' });
    expect((opened.ready!.info as Record<string, unknown>).requestProofsAvailable).toBe(true);
    expect(opened.sent.join('')).not.toContain(phone.token);
    // The same handshake again, as a tunnel could replay it, does not hold a place.
    const replayed = await openSocket(bridge, phone, 'proof', { ephemeral: opened.ephemeral, nonce: opened.nonce });
    expect(replayed.ready).toBeUndefined();
    expect(replayed.closed).toBe(4002);
    // A proof without a pinned encryption key proves nothing about the socket.
    const legacy = await bridge.send('/api/pair', { body: JSON.stringify({ code: await bridge.code(), name: 'Older' }) });
    const unpinned = { id: legacy.data.device.id as string, token: legacy.data.token as string, keys: await generateE2eeKeyPair() };
    expect((await openSocket(bridge, unpinned, 'proof')).closed).toBe(4001);
    // A proof for one handshake does not open another.
    const forged = await openSocket(bridge, { ...phone, token: 'd'.repeat(64) }, 'proof');
    expect(forged.closed).toBe(4001);
  });
});
