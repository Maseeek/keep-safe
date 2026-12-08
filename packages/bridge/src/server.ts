import { createCipheriv, createDecipheriv, createHash, timingSafeEqual, randomUUID, randomInt } from 'node:crypto';
import { createServer, type ClientRequest, type IncomingMessage, type RequestOptions, type ServerResponse } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { readFileSync } from 'node:fs';
import { readFile, stat, realpath } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { WebSocketServer, WebSocket } from 'ws';
import webpush, { type PushSubscription } from 'web-push';
import { visibleText } from '../../shared/src/sign-in-pages';
import { DECLINE_NOTE_LIMIT } from '../../shared/src/protocol';
import type { FrameHeader, BridgeInfo, EditableKind, FormFieldKind, FormState, FormSubmitValue, HistoryCleanupResult, LoginRequest, PairingState, ServerMessage, SsoProvider, ViewportRequest } from '../../shared/src/protocol';
import { findDesktopTools } from './desktop';
import { createJpegToH264Encoder, findH264Encoder, type JpegToH264Encoder } from './h264';
import { BrowserFrameChangedError, BrowserNavigationError, browserAvailable, createWarmBrowserPool, openBrowser, validateCdpUrl, validateTargetUrl, type BrowserFactory, type BrowserFrame, type BrowserSession } from './browser';
import { chooseBrowser } from './chrome';
import { atomicJsonWriter, createDeviceStore, DEVICE_LIFETIME_DAYS } from './devices';
import { createSiteProfileStore } from './site-profiles';
import { DestinationError } from './network';
import { validRtcCandidate, validRtcSdp, type RtcPeer, type RtcPeerFactory } from './webrtc';
import {
  deriveE2eeSession,
  E2EE_VERSION,
  e2eeKeyFingerprint,
  generateE2eeKeyPair,
  generateEphemeralKeyPair,
  isValidE2eeNonce,
  isValidE2eePublicKey,
  randomNonce,
  registerNativeAesGcm,
  sealPairingSecret,
  type E2eeKeyPairData,
  type E2eeSession,
} from '../../shared/src/e2ee';
import { pageSecurityHeaders } from '../../shared/src/page-headers';
import { parseRequestProof, REQUEST_PROOF_WINDOW_MS, requestProofMessage, socketProofMessage, usesRequestProof } from '../../shared/src/request-proof';

// Register native synchronous OpenSSL AES-256-GCM on Node.js so every E2EE
// WebSocket message and 60fps binary frame avoids libuv threadpool hops while
// producing bit-for-bit identical ciphertext and 16-byte GCM auth tags.
registerNativeAesGcm({
  encrypt(key, iv, aad, plaintext) {
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    cipher.setAAD(aad);
    const enc = cipher.update(plaintext);
    const fin = cipher.final();
    const tag = cipher.getAuthTag();
    const out = Buffer.allocUnsafe(enc.length + fin.length + tag.length);
    enc.copy(out, 0);
    fin.copy(out, enc.length);
    tag.copy(out, enc.length + fin.length);
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  },
  encryptPacket(key, iv, aad, prefix, parts) {
    let totalPlain = 0;
    for (const part of parts) totalPlain += part.byteLength;
    const out = Buffer.allocUnsafe(prefix.byteLength + totalPlain + 16);
    out.set(prefix, 0);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    cipher.setAAD(aad);
    let offset = prefix.byteLength;
    for (const part of parts) {
      const chunk = cipher.update(part);
      chunk.copy(out, offset);
      offset += chunk.length;
    }
    const fin = cipher.final();
    if (fin.length) { fin.copy(out, offset); offset += fin.length; }
    cipher.getAuthTag().copy(out, offset);
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  },
  decrypt(key, iv, aad, ciphertextWithTag) {
    if (ciphertextWithTag.length < 16) throw new Error('Encrypted payload too short.');
    const split = ciphertextWithTag.length - 16;
    const ct = ciphertextWithTag.subarray(0, split);
    const tag = ciphertextWithTag.subarray(split);
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    decipher.setAAD(aad);
    const dec = decipher.update(ct);
    const fin = decipher.final();
    if (fin.length === 0) return new Uint8Array(dec.buffer, dec.byteOffset, dec.byteLength);
    const out = Buffer.allocUnsafe(dec.length + fin.length);
    dec.copy(out, 0);
    fin.copy(out, dec.length);
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  },
});

// Pre-generated pool of strictly single-use P-256 ephemeral keypairs so E2EE
// WebSocket handshakes skip keygen latency without ever reusing an ephemeral key.
const ephemeralPool: Array<{ publicKey: string; privateKey: CryptoKey }> = [];
let ephemeralFilling = false;
function refillEphemeralPool() {
  if (ephemeralFilling || ephemeralPool.length >= 2) return;
  ephemeralFilling = true;
  void (async () => {
    try {
      while (ephemeralPool.length < 2) {
        ephemeralPool.push(await generateEphemeralKeyPair());
      }
    } catch { /* Fallback generates on demand. */ }
    finally { ephemeralFilling = false; }
  })();
}
function takeEphemeralKeyPair(): Promise<{ publicKey: string; privateKey: CryptoKey }> {
  const ready = ephemeralPool.pop();
  refillEphemeralPool();
  return ready ? Promise.resolve(ready) : generateEphemeralKeyPair();
}
refillEphemeralPool();

export interface BridgeOptions {
  ownerToken: string;
  agentToken: string;
  port?: number;
  appUrl?: string;
  publicUrl?: string;
  staticDir?: string;
  allowLocalUrls?: boolean;
  vapid?: { publicKey: string; privateKey: string };
  e2ee?: E2eeKeyPairData;
  subscriptionsFile?: string;
  devicesFile?: string;
  profilesDir?: string;
  browserFactory?: BrowserFactory;
  rtcPeerFactory?: RtcPeerFactory;
  now?: () => number;
  expiryIntervalMs?: number;
  inputDrainTimeoutMs?: number;
  /** How long a new socket has to authenticate. */
  authTimeoutMs?: number;
  /** Extra private-network addresses to listen on, such as a Tailscale IP. Loopback is always included. */
  listenHosts?: string[];
  /** Further exact origins allowed to call the bridge, such as its own tailnet address. */
  extraOrigins?: string[];
  computerName?: string;
  /** A public address that can change while the bridge runs, such as a tunnel. */
  link?: { url(): string | undefined; state(): string; ready(timeoutMs: number): Promise<boolean> };
}

/** The release this bridge runs, from the package it belongs to. */
const release = (JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

interface Entry {
  request: LoginRequest;
  /** What the owner told the agent when declining. Kept out of `request`, which
   * every paired phone is sent, and given only to the agent. */
  declineNote?: string;
  cdpUrl?: string;
  /** The saved site session this request's browser is signed in with, or was saved as. */
  profileId?: string;
  /** Set while this request's browser has that session's folder open. One that
   * was only saved into it, from a folder of its own, does not. */
  profileDir?: string;
  browser?: BrowserSession;
  opening?: Promise<BrowserSession>;
  controller?: Client;
  size?: { width: number; height: number };
  finalizing?: boolean;
  inputBarrier?: Promise<void>;
  draining?: Promise<void>;
  closing?: Promise<void>;
  frameEpoch?: string;
  navigating?: boolean;
  navigationAvailable?: boolean;
}
interface Client {
  /** The socket was opened on this computer, straight to the bridge. Only such
   * a socket may use the owner key. */
  local?: boolean;
  /** A tunnel or Tailscale Serve passed the socket on. */
  proxied?: boolean;
  lastFrame?: { data?: string; bytes?: Buffer; url: string; epoch: string; at: number }; idle: number; tick: number; ws: WebSocket; authenticated: boolean; master?: boolean; deviceId?: string; alive: boolean; watching?: string; timer?: ReturnType<typeof setTimeout>;
  /** Whatever is feeding this client images: a capture timer or a live stream. */
  frames?: { stop(): void; live: boolean; resetVideo?(fallback?: boolean): void };
  /** Asked for binary frames with `watch.stream`. */
  binary?: boolean;
  /** Acknowledges each frame it shows, so the stream is paced by the phone. */
  acks?: boolean;
  /** Accepts WebP frames for settled stills (`watch.webp`). */
  webp?: boolean;
  /** Accepts H.264 AVCC moving video frames (`watch.h264`). */
  h264?: boolean;
  /** The last frame number sent and the last one the phone acknowledged.
   * Both only grow while the socket is open, so a late acknowledgement from
   * an earlier view can never release frames early by more than it covers. */
  seq: number; acked: number; ackWaiters: Set<() => void>;
  /** Smoothed frame round-trip latency (ms), per-seq send metadata, and link quality tier. */
  seqSentAt: Map<number, { at: number; moving: boolean; bytes: number; behindStill?: boolean }>; bytesInFlight: number; ackRttMs: number;
  streamTier: 'high' | 'compact'; desiredTier: 'high' | 'compact'; slowAcks: number; fastAcks: number; tierChangedAt: number;
  /** Optional WebRTC DataChannel peer for low-latency frame delivery (falls back to WebSocket). */
  rtc?: RtcPeer;
  /** Application-layer AES-256-GCM session when paired with an E2EE device key. */
  e2ee?: E2eeSession;
  /** Serializes encrypted sends and receives so monotonic sequence numbers never race. */
  sendQueue: Promise<void>;
  recvQueue: Promise<void>;
  recvPending: number;
  /** When the last live frame left, to pace the stream. */
  streamedAt: number;
  /** When the owner last sent interactive input, so post-input frames sharpen promptly. */
  lastInputAt: number;
  /** Pointer moves received so far, and the ones that must not be skipped. */
  moves: number; keptMoves: Set<number>; lastWasMove: boolean;
  /** Serialized last sent form state, last URL inspected, and settle timer. */
  lastFormState?: string; lastFormUrl?: string; formTimer?: ReturnType<typeof setTimeout>;
  pendingFrame: boolean; operations: Promise<void>; count: number; window: number;
}
interface StoredSubscription extends PushSubscription { deviceId?: string }
const terminal = new Set(['completed', 'denied', 'expired']);
const historyRetentionHours = 24;
const historyRetentionMs = historyRetentionHours * 60 * 60 * 1000;
/** Below common tunnel and proxy idle timeouts. */
const longPollMaxSeconds = 30;
const longPollMaxWaiters = 32;
/** Capture cadence while the page is changing. Idle pages are sampled less often. */
const frameIntervalMs = 100;
/** A live stream sends at most about thirty frames a second, and fewer when
 * the images are large: roughly 2.5 MB a second at the very most. A page that
 * is not changing sends nothing. */
const streamIntervalMs = 33;
const streamBytesPerMs = 2500;
/** A phone that acknowledges frames is paced by what it has shown and by
 * unacknowledged bytes in flight, keeping tunnel buffers bounded while
 * sustaining 60fps across higher-RTT mobile links. */
const ackedIntervalMs = 8;
const maxJpegFramesInFlight = 2;
const maxVideoFramesInFlight = 8;
const maxBytesInFlight = 256_000;
/** A phone that stops acknowledging still gets about a frame a second. */
const ackWaitMs = 1000;
/** How long a stream must be still before the sharp image replaces the last moving one. */
const settleMs = 340;
/** Pointer moves arrive up to sixty times a second, beside keys and taps. */
const messagesPerSecond = 240;
/** Phones and owner pages that have authenticated, and sockets that have not
 * yet. Anyone who can reach the bridge can open the second kind, so they are
 * counted apart and can never take a place the first kind needs. */
const authenticatedSockets = 10;
const pendingSockets = 32;
/** A socket closed with this has not been refused: it was slow to authenticate
 * and can try again. 4001 means the key itself was not accepted. */
const authTimeoutCode = 4002;
const sleep = (milliseconds: number) => new Promise<void>(resolve => { setTimeout(resolve, milliseconds); });
const pairingCodeLifetimeMs = 10 * 60 * 1000;
const pairingAlphabet = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
const editableKinds = new Set<EditableKind>(['text', 'password', 'email', 'numeric', 'tel', 'url', 'search']);
const formFieldKinds = new Set<FormFieldKind>(['email', 'username', 'password', 'otp', 'text']);
const ssoProviders = new Set<SsoProvider>(['google', 'github', 'apple']);
const allowedKeys = new Set(['Enter', 'Tab', 'Shift+Tab', 'Backspace', 'Delete', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Space', 'ControlOrMeta+A']);

function equalToken(actual: string | undefined, expected: string) {
  if (!actual) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}
/** Headers a tunnel, Tailscale Serve or another proxy adds. A request that
 * carries one came from somewhere else, whatever address it arrived from. */
const forwardedHeaders = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'cf-connecting-ip', 'cf-ray', 'cdn-loop', 'tailscale-user-login'];
/** True for a request made on this computer straight to the bridge: from a
 * loopback address, to a loopback host name, through no proxy. A Cloudflare
 * tunnel connects from loopback too, but with the public host name and its
 * own headers; a tailnet listener sees the phone's address. */
function onThisComputer(request: IncomingMessage) {
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')) return false;
  if (throughProxy(request)) return false;
  const host = (request.headers.host ?? '').toLowerCase().replace(/:\d{1,5}$/, '');
  return ['127.0.0.1', 'localhost', '[::1]'].includes(host);
}
/** A request a tunnel or Tailscale Serve passed on. */
function throughProxy(request: IncomingMessage) { return forwardedHeaders.some(name => request.headers[name] !== undefined); }
const pairAgainEncrypted = 'Pair this phone again from your computer. A phone that reaches it through a tunnel must use an encrypted connection.';
const ownerKeyHere = 'The owner key works only on the computer running Keep Safe. Pair this phone with a code from keep-safe pair.';
const agentKeyHere = 'The agent key works only on the computer running Keep Safe, where the browser it is handed back is.';
function authorization(request: IncomingMessage) {
  const header = request.headers.authorization;
  return header?.startsWith('Bearer ') ? header.slice(7) : undefined;
}
/** The address a request asks for. Anyone who can reach the bridge chooses the
 * text, and some of it, such as "//", is no address at all. */
function requestAddress(request: IncomingMessage): URL | undefined {
  try { return new URL(request.url ?? '/', 'http://localhost'); } catch { return undefined; }
}
function safeText(value: unknown, name: string, max: number, fallback?: string, lines = false) {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) throw new HttpError(400, `${name} must be 1–${max} characters.`);
  // What an agent writes is read by the owner, so nothing in it may be unseen.
  const text = lines ? value.trim().split('\n').map(visibleText).join('\n') : visibleText(value);
  if (!text) throw new HttpError(400, `${name} must be 1–${max} characters.`);
  return text;
}
/** Names the agent says the sign-in will ask for. Anything that looks like a
 * value rather than a name, such as text with an @ or a long run of digits, is
 * refused so a mistaken agent cannot put a secret in front of the owner. */
function fieldNames(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 6) throw new HttpError(400, 'fields must be a list of up to 6 names.');
  const names = value.map(item => safeText(item, 'Each field name', 40));
  if (names.some(name => /[@\\:=]|\d{5,}/.test(name))) throw new HttpError(400, 'fields are names such as "Email" or "Password", never values.');
  return names.length ? [...new Set(names)] : undefined;
}
class HttpError extends Error { constructor(readonly status: number, message: string, readonly extra?: Record<string, unknown>) { super(message); } }
/** Why the owner's phone could not do something, written for the owner. Other
 * errors are answered with a general message: they can name internals. */
class OwnerNotice extends Error {}
/** Bodies read before their route, because a signed request's proof covers its body. */
const readBodies = new WeakMap<IncomingMessage, Buffer>();
async function rawBody(request: IncomingMessage) {
  const read = readBodies.get(request);
  if (read) return read;
  let length = 0;
  const parts: Buffer[] = [];
  for await (const part of request) { const data = Buffer.from(part); length += data.length; if (length > 16_384) throw new HttpError(413, 'Request body is too large.'); parts.push(data); }
  const body = Buffer.concat(parts);
  readBodies.set(request, body);
  return body;
}
async function jsonBody(request: IncomingMessage) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'Use application/json.');
  const body = await rawBody(request);
  try { const value: unknown = JSON.parse(body.toString()); if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(); return value as Record<string, unknown>; }
  catch { throw new HttpError(400, 'Invalid JSON object.'); }
}
function pushSubscription(value: Record<string, unknown>): PushSubscription {
  const subscription = (value.subscription && typeof value.subscription === 'object' ? value.subscription : value) as Record<string, unknown>;
  if (typeof subscription.endpoint !== 'string' || subscription.endpoint.length > 4096) throw new HttpError(400, 'Invalid push subscription.');
  let endpoint: URL;
  try { endpoint = new URL(subscription.endpoint); } catch { throw new HttpError(400, 'Invalid push endpoint.'); }
  const trusted = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'push.services.mozilla.com', 'web.push.apple.com', 'notify.windows.com'];
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || (endpoint.port && endpoint.port !== '443') || !trusted.some(host => endpoint.hostname === host || (host === 'notify.windows.com' && endpoint.hostname.endsWith('.notify.windows.com')))) throw new HttpError(400, 'Unsupported browser push service.');
  const keys = subscription.keys as Record<string, unknown> | undefined;
  if (!keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string' || !/^[A-Za-z0-9_=-]{40,200}$/.test(keys.p256dh) || !/^[A-Za-z0-9_=-]{16,100}$/.test(keys.auth)) throw new HttpError(400, 'Invalid push subscription keys.');
  return { endpoint: endpoint.href, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}
function clamp(value: number, low: number, high: number) { return Math.max(low, Math.min(high, value)); }
/** Phones describe their screen; the bridge decides the limits. */
function viewportOf(value: unknown): ViewportRequest | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid viewport.');
  const { width, height, scale, touch } = value as Record<string, unknown>;
  if (typeof width !== 'number' || typeof height !== 'number' || !Number.isFinite(width) || !Number.isFinite(height)) throw new Error('Invalid viewport.');
  return {
    width: clamp(Math.round(width), 320, 1280), height: clamp(Math.round(height), 320, 1400),
    scale: typeof scale === 'number' && Number.isFinite(scale) ? Math.round(clamp(scale, 1, 3) * 8) / 8 : 1,
    touch: touch === true,
  };
}
function matchingSubscription(stored: StoredSubscription | undefined, subscription: PushSubscription, deviceId: string | undefined) {
  return !!stored && stored.deviceId === deviceId && stored.endpoint === subscription.endpoint &&
    stored.keys.p256dh === subscription.keys.p256dh && stored.keys.auth === subscription.keys.auth;
}
function createPushTransport() {
  // web-push accepts a private HTTPS agent. Node dispatches ClientRequests via
  // addRequest (not declared by @types/node), before DNS/socket establishment.
  const agent = new HttpsAgent({ keepAlive: false }) as HttpsAgent & { addRequest(request: ClientRequest, options: RequestOptions): void };
  const dispatch = agent.addRequest;
  const pending = new Map<ClientRequest, () => void>();
  let closed = false;
  agent.addRequest = (request, options) => {
    if (closed) { queueMicrotask(() => request.destroy(new Error('Notification delivery stopped.'))); return; }
    const timer = setTimeout(() => request.destroy(new Error('Notification delivery timed out.')), 5000);
    timer.unref();
    const finished = () => { clearTimeout(timer); pending.delete(request); };
    pending.set(request, finished);
    request.once('close', finished);
    try { dispatch.call(agent, request, options); }
    catch (error) { finished(); throw error; }
  };
  return {
    agent,
    close() {
      closed = true;
      for (const [request, finished] of pending) { finished(); request.destroy(new Error('Notification delivery stopped.')); }
      agent.destroy();
    },
  };
}

export async function createBridge(options: BridgeOptions) {
  if (!options.ownerToken || !options.agentToken || options.ownerToken === options.agentToken) throw new Error('Separate owner and agent tokens are required.');
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const clients = new Set<Client>();
  const subscriptions = new Map<string, StoredSubscription>();
  const notifications = new Set<Promise<void>>();
  const pushTransport = createPushTransport();
  let devicePairing = Promise.resolve();
  const devices = await createDeviceStore(options.devicesFile, now);
  if (devices.prune().length) await devices.persist();
  const profiles = await createSiteProfileStore(options.profilesDir, now);
  await profiles.prune();
  const e2eeKeys = options.e2ee ?? await generateE2eeKeyPair();
  /** Carried in every pairing link and QR code, so a phone checks the key the
   * network hands it against the one on this computer's screen. */
  const e2eeFingerprint = await e2eeKeyFingerprint(e2eeKeys.publicKey);
  const subscriptionsWriter = atomicJsonWriter(options.subscriptionsFile);
  const persistSubscriptions = () => subscriptionsWriter.write([...subscriptions.values()]);
  const available = !!options.browserFactory || await browserAvailable();
  /** Which browser a managed sign-in opens here: the owner's Chrome as a window, or the hidden bundled one. */
  const managedBrowser = options.browserFactory ? undefined : (await chooseBrowser()).kind;
  const warmPool = !options.browserFactory && managedBrowser === 'bundled' ? createWarmBrowserPool(!!options.allowLocalUrls) : undefined;
  let lastPhoneViewport: ViewportRequest | undefined;
  /** Where the owner signs in to that Chrome: on a private display with no remote debugging, or in the window itself. */
  const desktopSignIn = managedBrowser === 'chrome' ? await findDesktopTools() : undefined;
  const h264Ffmpeg = await findH264Encoder();
  const computerName = options.computerName?.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60);
  const info: BridgeInfo = { name: 'Keep Safe', version: release, browserAvailable: available, pushEnabled: !!options.vapid, pushManagementAvailable: true, historyRetentionHours, pageControlsAvailable: true, navigationAvailable: true, pairingCodesAvailable: true, liveViewAvailable: true, streamAvailable: true, frameAcks: true, webpAvailable: true, ...(h264Ffmpeg ? { h264Available: true } : {}), tabsAvailable: true, selectionAvailable: true, formFillAvailable: true, checkedFillAvailable: true, declineNotesAvailable: true, requestProofsAvailable: true, siteProfilesAvailable: profiles.enabled, webrtcAvailable: Boolean(options.rtcPeerFactory), e2eePublicKey: e2eeKeys.publicKey, deviceLifetimeDays: DEVICE_LIFETIME_DAYS, ...(computerName ? { computerName } : {}), ...(options.vapid ? { vapidPublicKey: options.vapid.publicKey } : {}) };
  const origins = new Set(['http://localhost:5173', 'http://127.0.0.1:5173']);
  for (const value of [options.appUrl, options.publicUrl, ...(options.extraOrigins ?? [])]) if (value) origins.add(new URL(value).origin);
  // One-time codes let a phone pair without ever seeing the owner token. They
  // live in memory only: a restart cancels every unclaimed code.
  const allowedOrigin = (origin: string) => origins.has(origin) || origin === options.link?.url();
  let localUrl = '';
  /** What the phone opens: the app, the one-time code, and where this computer is. */
  const pairingLink = (code: string) => {
    const address = options.link ? options.link.url() : options.publicUrl ?? localUrl;
    if (!address) return undefined;
    const link = new URL(options.appUrl ?? address);
    link.hash = new URLSearchParams({ pair: code, ...(link.origin === new URL(address).origin ? {} : { bridge: address }), key: e2eeFingerprint }).toString();
    return link.href;
  };
  const pairingCodes = new Map<string, { expiresAt: number; claimed?: { name: string; at: number } }>();
  let pairingFailures = 0;
  const prunePairing = () => { for (const [code, item] of pairingCodes) if (now() >= item.expiresAt + (item.claimed ? 120_000 : 0)) pairingCodes.delete(code); };
  /** Every address a phone can reach this bridge at. */
  const ownAddress = (value: unknown) => typeof value === 'string' &&
    [options.link?.url(), options.publicUrl, ...(options.extraOrigins ?? []), localUrl, localUrl.replace('127.0.0.1', 'localhost')]
      .some(address => !!address && new URL(address).origin === value);
  function knownPairing(value: unknown) {
    prunePairing();
    const supplied = typeof value === 'string' ? value.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
    let found: { code: string; item: { expiresAt: number; claimed?: { name: string; at: number } } } | undefined;
    for (const [code, item] of pairingCodes) if (equalToken(supplied, code)) found = { code, item };
    return found;
  }
  /** A phone's scan, the QR page and the terminal that waits for it all arrive
   * from one address. Whoever knows a code has an allowance of its own, so they
   * cannot use up each other's, and neither can a stranger's requests. */
  function pairingFrom(request: IncomingMessage, value: unknown) {
    const known = knownPairing(value);
    rate(request, known ? `pairing:${known.code}` : undefined);
    if (known) return known;
    // Guessing must not be free: ten misses cancel every unclaimed code.
    if (++pairingFailures >= 10) { pairingFailures = 0; for (const [code, item] of pairingCodes) if (!item.claimed) pairingCodes.delete(code); }
    return undefined;
  }
  if (options.subscriptionsFile) {
    let pruned = false;
    try {
      const items: unknown = JSON.parse(await readFile(options.subscriptionsFile, 'utf8'));
      if (Array.isArray(items)) for (const item of items.slice(0, 10)) {
        try {
          const sub = pushSubscription(item);
          const id: unknown = (item as Record<string, unknown>).deviceId;
          if (id !== undefined && (typeof id !== 'string' || !devices.active(id))) { pruned = true; continue; }
          subscriptions.set(sub.endpoint, { ...sub, ...(typeof id === 'string' ? { deviceId: id } : {}) });
        } catch { pruned = true; /* Ignore invalid, never send to untrusted endpoints. */ }
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Push subscriptions could not be loaded.'); }
    if (pruned) await persistSubscriptions();
  }
  const list = () => [...entries.values()].map(item => ({ ...item.request })).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  function validClient(client: Client) {
    if (!client.authenticated) return false;
    if (client.master || (client.deviceId && devices.active(client.deviceId, true))) return true;
    unwatch(client);
    client.ws.close(4001, 'Phone pairing expired or revoked');
    return false;
  }
  function send(client: Client, message: ServerMessage) {
    if ((!client.authenticated || validClient(client)) && client.ws.readyState === WebSocket.OPEN && client.ws.bufferedAmount < 2_000_000) {
      if (client.e2ee) {
        const channel = client.e2ee;
        if (channel.encryptJsonSync) {
          try {
            client.ws.send(channel.encryptJsonSync(message));
          } catch {
            if (client.ws.readyState === WebSocket.OPEN) client.ws.close(4003, 'Encrypted channel error');
          }
          return;
        }
        client.sendQueue = client.sendQueue.then(async () => {
          if (client.ws.readyState !== WebSocket.OPEN || client.ws.bufferedAmount >= 2_000_000) return;
          const wire = await channel.encryptJson(message);
          if (client.ws.readyState === WebSocket.OPEN) client.ws.send(wire);
        }).catch(() => {
          if (client.ws.readyState === WebSocket.OPEN) client.ws.close(4003, 'Encrypted channel error');
        });
        return;
      }
      client.ws.send(JSON.stringify(message));
    }
  }
  /** Held long-poll responses. Each callback re-checks its own request and releases itself when it changed. */
  const waiters = new Set<(stop?: boolean) => void>();
  function broadcast() {
    const message: ServerMessage = { type: 'requests', requests: list(), now: new Date(now()).toISOString() };
    for (const client of clients) if (client.authenticated) send(client, message);
    for (const waiter of [...waiters]) waiter();
  }
  function waitForChange(id: string, entry: Entry, since: string, milliseconds: number, response: ServerResponse) {
    return new Promise<void>(resolve => {
      const release = () => { clearTimeout(timer); waiters.delete(check); response.off('close', release); resolve(); };
      const check = (stop?: boolean) => { if (stop || entries.get(id) !== entry || terminal.has(entry.request.status) || entry.request.updatedAt !== since) release(); };
      const timer = setTimeout(release, milliseconds);
      waiters.add(check);
      response.once('close', release);
    });
  }
  function unwatch(client: Client) {
    client.frames?.stop();
    client.frames = undefined;
    client.rtc?.close();
    client.rtc = undefined;
    client.seqSentAt.clear();
    client.bytesInFlight = 0;
    client.ackRttMs = 0;
    client.h264 = false;
    client.streamTier = 'high';
    client.desiredTier = 'high';
    client.slowAcks = 0;
    client.fastAcks = 0;
    client.tierChangedAt = 0;
    client.lastFrame = undefined;
    client.lastFormState = undefined;
    client.lastFormUrl = undefined;
    clearTimeout(client.formTimer);
    client.formTimer = undefined;
    if (client.watching) {
      const entry = entries.get(client.watching);
      if (entry?.controller === client) {
        entry.controller = undefined;
        // A phone that leaves mid-drag must not leave a finger or mouse button
        // down on the page. The release joins the barrier a handback waits for.
        const releasing = entry.closing ? undefined : entry.browser?.releasePointers?.();
        if (releasing) {
          const barrier = Promise.allSettled([entry.inputBarrier ?? Promise.resolve(), releasing]).then(() => {});
          entry.inputBarrier = barrier;
          void barrier.then(() => { if (entry.inputBarrier === barrier) entry.inputBarrier = undefined; });
        }
      }
    }
    client.watching = undefined;
  }
  /** Compares two frame payloads without forcing base64 encoding on raw binary frames. */
  function sameImage(left: { data?: string; bytes?: Buffer }, right: { data?: string; bytes?: Buffer }) {
    if (left.bytes && right.bytes) return left.bytes.equals(right.bytes);
    return left.data !== undefined && left.data === right.data;
  }
  /** One image or video access unit for the phone, in the form it asked for. */
  function sendFrame(client: Client, header: FrameHeader, image: Pick<BrowserFrame, 'data' | 'bytes' | 'mime' | 'key' | 'avcC' | 'codedWidth' | 'codedHeight'>, moving = false) {
    const withMime: FrameHeader = {
      ...header,
      ...(image.mime === 'image/webp' || image.mime === 'video/h264' ? { mime: image.mime } : {}),
      ...(image.mime === 'video/h264' && image.key ? { key: true } : {}),
      ...(image.mime === 'video/h264' && image.avcC ? { avcC: image.avcC } : {}),
      ...(image.mime === 'video/h264' && image.codedWidth && image.codedHeight ? { codedWidth: image.codedWidth, codedHeight: image.codedHeight } : {}),
    };
    if (!client.binary) { send(client, { ...withMime, data: image.data }); return; }
    if (!validClient(client) || client.ws.readyState !== WebSocket.OPEN) return;
    const seq = client.acks ? ++client.seq : undefined;
    const meta = Buffer.from(JSON.stringify(seq !== undefined ? { ...withMime, seq } : withMime));
    const body = image.bytes ?? Buffer.from(image.data, 'base64');
    const frameBytes = 4 + meta.length + body.length;
    if (seq !== undefined) {
      let behindStill = false;
      if (moving) {
        for (const item of client.seqSentAt.values()) {
          if (!item.moving) { behindStill = true; break; }
        }
      }
      client.seqSentAt.set(seq, { at: Date.now(), moving, bytes: frameBytes, ...(behindStill ? { behindStill: true } : {}) });
      client.bytesInFlight += frameBytes;
      if (client.seqSentAt.size > 32) {
        const oldest = client.seqSentAt.entries().next().value as [number, { at: number; moving: boolean; bytes: number; behindStill?: boolean }] | undefined;
        if (oldest !== undefined) {
          client.seqSentAt.delete(oldest[0]);
          client.bytesInFlight = Math.max(0, client.bytesInFlight - oldest[1].bytes);
        }
      }
    }
    if (client.e2ee) {
      const channel = client.e2ee;
      if (channel.encryptBinaryPartsSync) {
        try {
          const lenBuf = Buffer.allocUnsafe(4);
          lenBuf.writeUInt32BE(meta.length, 0);
          const encrypted = channel.encryptBinaryPartsSync([lenBuf, meta, body]);
          const wire = Buffer.from(encrypted.buffer, encrypted.byteOffset, encrypted.byteLength);
          if (client.rtc?.ready && client.rtc.sendBinary(wire)) return;
          if (client.ws.readyState === WebSocket.OPEN) client.ws.send(wire, { binary: true });
        } catch {
          if (client.ws.readyState === WebSocket.OPEN) client.ws.close(4003, 'Encrypted channel error');
        }
        return;
      }
      const packet = Buffer.allocUnsafe(frameBytes);
      packet.writeUInt32BE(meta.length, 0);
      meta.copy(packet, 4);
      body.copy(packet, 4 + meta.length);
      if (channel.encryptBinarySync) {
        try {
          const encrypted = channel.encryptBinarySync(packet);
          const wire = Buffer.from(encrypted.buffer, encrypted.byteOffset, encrypted.byteLength);
          if (client.rtc?.ready && client.rtc.sendBinary(wire)) return;
          if (client.ws.readyState === WebSocket.OPEN) client.ws.send(wire, { binary: true });
        } catch {
          if (client.ws.readyState === WebSocket.OPEN) client.ws.close(4003, 'Encrypted channel error');
        }
        return;
      }
      client.sendQueue = client.sendQueue.then(async () => {
        if (client.ws.readyState !== WebSocket.OPEN) return;
        const encrypted = await channel.encryptBinary(packet);
        const wire = Buffer.from(encrypted.buffer, encrypted.byteOffset, encrypted.byteLength);
        if (client.rtc?.ready && client.rtc.sendBinary(wire)) return;
        if (client.ws.readyState === WebSocket.OPEN) client.ws.send(wire, { binary: true });
      }).catch(() => {
        if (client.ws.readyState === WebSocket.OPEN) client.ws.close(4003, 'Encrypted channel error');
      });
      return;
    }
    const packet = Buffer.allocUnsafe(frameBytes);
    packet.writeUInt32BE(meta.length, 0);
    meta.copy(packet, 4);
    body.copy(packet, 4 + meta.length);
    if (client.rtc?.ready && client.rtc.sendBinary(packet)) return;
    client.ws.send(packet, { binary: true });
  }
  /** True while the phone has room in both frame count and unacked byte budget. */
  function roomFor(client: Client) {
    if (!client.acks) return true;
    const inFlight = client.seq - client.acked;
    if (inFlight <= 0) return true;
    if (client.h264) return inFlight < maxVideoFramesInFlight && client.bytesInFlight < maxBytesInFlight;
    return inFlight < maxJpegFramesInFlight && client.bytesInFlight < maxBytesInFlight;
  }
  /** Waits until the phone has room for another frame, or the wait limit passes. */
  async function waitForRoom(client: Client, stopped: () => boolean) {
    const deadline = Date.now() + ackWaitMs;
    while (!roomFor(client) && !stopped() && client.ws.readyState === WebSocket.OPEN && Date.now() < deadline) {
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); client.ackWaiters.delete(done); resolve(); };
        const timer = setTimeout(done, Math.max(1, deadline - Date.now()));
        client.ackWaiters.add(done);
      });
    }
  }
  function acknowledge(client: Client, seq: unknown) {
    if (!Number.isSafeInteger(seq) || (seq as number) <= client.acked || (seq as number) > client.seq) return;
    const confirmed = seq as number;
    const sent = client.seqSentAt.get(confirmed);
    for (const [key, item] of client.seqSentAt) {
      if (key <= confirmed) {
        client.seqSentAt.delete(key);
        client.bytesInFlight = Math.max(0, client.bytesInFlight - item.bytes);
      }
    }
    if (sent !== undefined) {
      const sample = Math.max(0, Date.now() - sent.at);
      client.ackRttMs = client.ackRttMs > 0 ? Math.round(client.ackRttMs * 0.7 + sample * 0.3) : sample;
      // Track link speed from every ack, and record the target moving tier without
      // retargeting while idle (applied cleanly once moving frames flow).
      // H.264 delta frames are ~10-50x smaller than raw JPEGs, so use a higher
      // congestion threshold and cooldown to avoid restarting the encoder on normal 4G RTT.
      if (client.h264) {
        if (client.desiredTier === 'high') {
          if (sent.moving && !sent.behindStill && sample > 220 && client.ackRttMs > 200) {
            client.fastAcks = 0;
            if (++client.slowAcks >= 4) {
              client.desiredTier = 'compact';
              client.slowAcks = 0;
              client.tierChangedAt = Date.now();
            }
          } else if (sent.moving && !sent.behindStill) client.slowAcks = 0;
        } else if (sent.moving && Date.now() - client.tierChangedAt >= 5000 && sample < 75 && client.ackRttMs < 85) {
          client.slowAcks = 0;
          if (++client.fastAcks >= 12) {
            client.desiredTier = 'high';
            client.fastAcks = 0;
            client.tierChangedAt = Date.now();
          }
        } else if (sent.moving) client.fastAcks = 0;
      } else if (client.desiredTier === 'high') {
        if (sample > 110 || client.ackRttMs > 110) {
          client.fastAcks = 0;
          if (++client.slowAcks >= 2) {
            client.desiredTier = 'compact';
            client.slowAcks = 0;
            client.tierChangedAt = Date.now();
          }
        } else client.slowAcks = 0;
      } else if (sent.moving && sample < 65 && client.ackRttMs < 75) {
        client.slowAcks = 0;
        if (++client.fastAcks >= 4) {
          client.desiredTier = 'high';
          client.fastAcks = 0;
          client.tierChangedAt = Date.now();
        }
      } else if (sent.moving) client.fastAcks = 0;
    }
    client.acked = confirmed;
    for (const waiter of [...client.ackWaiters]) waiter();
  }
  function closeEntry(entry: Entry): Promise<void> {
    if (entry.controller) unwatch(entry.controller);
    if (entry.closing) return entry.closing;
    const browser = entry.browser;
    if (!browser) return Promise.resolve();
    // Retain the reference until close succeeds. Other expiry/cleanup calls must
    // not remove a record while its browser is still closing, or after a failure.
    const closing = Promise.resolve().then(() => browser.close()).then(async () => {
      // A session that was wiped or ended while this browser had its folder open
      // can have been written back since.
      const dir = entry.profileDir;
      entry.profileDir = undefined;
      if (dir) await profiles.discard(dir).catch(() => {});
      if (entry.browser === browser) entry.browser = undefined;
    }, () => { /* A later expiry pass can retry this browser without losing its reference. */ }).finally(() => {
      if (entry.closing === closing) entry.closing = undefined;
    });
    entry.closing = closing;
    return closing;
  }
  /** Whether another request's browser has a saved session's folder open. */
  function profileInUse(dir: string, except: Entry) {
    return [...entries.values()].some(other => other !== except && other.profileDir === dir && (other.browser || other.opening || other.closing));
  }
  /** The saved session this request's browser was opened on is gone. */
  const wiped = (entry: Entry) => !!entry.profileDir && !(entry.profileId && profiles.getById(entry.profileId));
  /** Closes a browser on a saved session that was wiped. What it showed is nobody's any more. */
  async function discardBrowser(entry: Entry) {
    await closeEntry(entry);
    entry.profileId = undefined;
    delete entry.request.savedSession;
  }
  function removable(entry: Entry) {
    return terminal.has(entry.request.status) && now() >= Date.parse(entry.request.expiresAt) &&
      !entry.browser && !entry.opening && !entry.finalizing && !entry.draining && !entry.inputBarrier && !entry.closing;
  }
  function clearHistory(automatic = false): HistoryCleanupResult {
    let removed = 0; let protectedCount = 0;
    for (const [id, entry] of entries) {
      if (!terminal.has(entry.request.status)) continue;
      if (removable(entry) && (!automatic || now() >= Date.parse(entry.request.expiresAt) + historyRetentionMs)) { entries.delete(id); removed++; }
      else protectedCount++;
    }
    return { removed, protected: protectedCount, requests: list() };
  }
  let lastProfilePruneAt = -Infinity;
  async function expire() {
    const expiredDevices = devices.prune();
    if (expiredDevices.length) {
      for (const id of expiredDevices) disconnectDevice(id);
      await devices.persist();
      await persistSubscriptions();
    }
    const currentNow = now();
    if (profiles.enabled && (options.now !== undefined || currentNow - lastProfilePruneAt >= 1000)) {
      lastProfilePruneAt = currentNow;
      await profiles.prune().catch(() => {});
    }
    let changed = false;
    for (const entry of entries.values()) {
      if (currentNow < Date.parse(entry.request.expiresAt)) continue;
      if (!terminal.has(entry.request.status)) { entry.request.status = 'expired'; entry.request.updatedAt = new Date(currentNow).toISOString(); changed = true; }
      // Metadata APIs stay responsive during slow closes. The tracked promise
      // and retained browser reference protect the outcome until cleanup finishes.
      void closeEntry(entry);
    }
    if (clearHistory(true).removed || changed) broadcast();
  }
  function checkEntry(id: string) { const entry = entries.get(id); if (!entry) throw new HttpError(404, 'Request not found.'); return entry; }
  function active(entry: Entry, client: Client) { return validClient(client) && !entry.finalizing && !entry.draining && !terminal.has(entry.request.status) && now() < Date.parse(entry.request.expiresAt) && entry.controller === client && client.watching === entry.request.id && client.ws.readyState === WebSocket.OPEN; }
  function pushFormState(entry: Entry, client: Client, state: FormState, force = false) {
    if (!active(entry, client)) return;
    const serialized = JSON.stringify(state);
    if (!force && client.lastFormState === serialized) return;
    client.lastFormState = serialized;
    send(client, { type: 'form-state', requestId: entry.request.id, state });
  }
  async function reportFormState(entry: Entry, client: Client, force = false) {
    const browser = entry.browser;
    if (!browser?.inspectForm || entry.navigating || !active(entry, client)) return;
    try {
      const state = await browser.inspectForm();
      if (entry.browser === browser && !entry.navigating && active(entry, client)) pushFormState(entry, client, state, force);
    } catch { /* A navigating page will report once settled. */ }
  }
  function maybeReportForm(entry: Entry, client: Client, url: string) {
    if (!entry.browser?.inspectForm || client.lastFormUrl === url) return;
    client.lastFormUrl = url;
    clearTimeout(client.formTimer);
    void reportFormState(entry, client);
    // Re-check shortly after navigation so SPA/delayed login forms are detected once mounted.
    client.formTimer = setTimeout(() => {
      client.formTimer = undefined;
      if (client.lastFormUrl === url && active(entry, client)) void reportFormState(entry, client);
    }, 350);
    client.formTimer.unref();
  }
  async function frame(entry: Entry, client: Client) {
    if (client.pendingFrame || entry.navigating || !entry.browser || !active(entry, client)) return;
    // A slow phone link skips captures instead of queuing stale images.
    if (client.ws.bufferedAmount > 512_000 || !roomFor(client)) return;
    client.pendingFrame = true;
    const epoch = entry.frameEpoch ??= randomUUID();
    try {
      const result = await entry.browser.frame();
      if (active(entry, client) && !entry.navigating && entry.frameEpoch === epoch) {
        entry.size = { width: result.width, height: result.height };
        entry.navigationAvailable = !!entry.browser?.navigate && result.navigationAvailable === true;
        // An unchanged page costs no bandwidth, apart from one image a second
        // that keeps the phone's freshness checks satisfied.
        const last = client.lastFrame;
        const time = Date.now();
        const unchanged = !!last && sameImage(last, result);
        if (last && last.epoch === epoch && last.url === result.url && unchanged && time - last.at < 1000) { client.idle++; return; }
        if (!last || !unchanged) client.idle = 0; else client.idle++;
        client.lastFrame = { ...(result.bytes ? { bytes: result.bytes } : { data: result.data }), url: result.url, epoch, at: time };
        sendFrame(client, { type: 'frame', requestId: entry.request.id, width: result.width, height: result.height, url: result.url, frameEpoch: epoch, navigationAvailable: entry.navigationAvailable, ...(result.gestures ? { gestures: true } : {}), ...(result.addressInView ? { addressInView: true } : {}) }, result);
        maybeReportForm(entry, client, result.url);
      }
    } catch (error) { if (!(error instanceof BrowserFrameChangedError) && active(entry, client) && !entry.navigating && entry.frameEpoch === epoch) { send(client, { type: 'error', message: 'The browser could not be displayed. Reopen the session to try again.' }); unwatch(client); } }
    finally { client.pendingFrame = false; }
  }
  function resumeController(entry: Entry) {
    const client = entry.controller;
    if (!client || !entry.browser || !active(entry, client)) return;
    if (entry.request.status !== 'active') { entry.request.status = 'active'; entry.request.updatedAt = new Date(now()).toISOString(); broadcast(); }
    if (!client.frames) { void frame(entry, client); client.frames = startFrames(entry, client); }
  }
  /** Tells the controlling phone which windows the session has, now and whenever that changes. */
  function followTabs(entry: Entry, client: Client) {
    const browser = entry.browser;
    if (!browser?.tabs || !browser.onTabs) return () => {};
    let stopped = false; let timer: ReturnType<typeof setTimeout> | undefined; let reading = false; let again = false;
    const report = async () => {
      if (reading) { again = true; return; }
      reading = true;
      try {
        const tabs = await browser.tabs!();
        if (!stopped && entry.browser === browser && active(entry, client)) send(client, { type: 'tabs', requestId: entry.request.id, tabs: tabs.slice(0, 12) });
      } catch { /* The next change reports again. */ }
      finally { reading = false; if (again && !stopped) { again = false; void report(); } }
    };
    // Several changes arrive together when a window opens and loads.
    const off = browser.onTabs(() => { clearTimeout(timer); timer = setTimeout(() => { void report(); }, 120); });
    void report();
    return () => { stopped = true; clearTimeout(timer); off(); };
  }
  function startFrames(entry: Entry, client: Client): NonNullable<Client['frames']> {
    const feed = feedFrames(entry, client);
    const stopTabs = followTabs(entry, client);
    const stopForm = entry.browser?.onFormState?.(state => pushFormState(entry, client, state)) ?? (() => {});
    return {
      get live() { return feed.live; },
      stop() { stopForm(); stopTabs(); feed.stop(); },
      resetVideo(fallback?: boolean) { feed.resetVideo?.(fallback); },
    };
  }
  function feedFrames(entry: Entry, client: Client): NonNullable<Client['frames']> {
    client.idle = 0; client.tick = 0;
    const capture = () => {
      // Still pages drop to a third of the cadence. Any input restores it.
      const timer = setInterval(() => { if (client.idle > 10 && ++client.tick % 3) return; void frame(entry, client); }, frameIntervalMs);
      return () => clearInterval(timer);
    };
    const browser = entry.browser;
    if (!client.binary || !browser?.stream) return { stop: capture(), live: false };
    client.streamTier = 'high'; client.desiredTier = 'high'; client.slowAcks = 0; client.fastAcks = 0; client.tierChangedAt = 0;
    browser.setStreamQuality?.('high');
    // Lazily spawn ffmpeg/libx264 only once actual page motion begins (moving >= 2)
    // so static login pages open with zero encoder startup overhead or CPU churn.
    let h264Encoder: JpegToH264Encoder | undefined;
    let sawNativeVideo = false;
    // The browser pushes a frame whenever the page repaints. Nothing is sent
    // while the page is still.
    let stopped = false; let end: (() => void) | undefined; let settle: ReturnType<typeof setTimeout> | undefined;
    const feed: NonNullable<Client['frames']> = {
      stop() {
        stopped = true;
        clearTimeout(settle);
        h264Encoder?.close();
        h264Encoder = undefined;
        end?.();
      },
      live: true,
      resetVideo(fallback?: boolean) {
        if (stopped) return;
        if (fallback) {
          client.h264 = false;
          h264Encoder?.close();
          h264Encoder = undefined;
          if (sawNativeVideo && active(entry, client) && entry.browser === browser) {
            client.frames?.stop();
            client.frames = startFrames(entry, client);
          } else {
            void frame(entry, client);
          }
          return;
        }
        h264Encoder?.requestKeyframe();
        browser.requestKeyframe?.();
      },
    };
    const isStopped = () => stopped;
    const current = () => !stopped && !!client.frames && !entry.navigating && entry.browser === browser && active(entry, client);
    /** Moving frames sent so far. A sharp still is sent only if none followed it. */
    let moving = 0;
    /** Moving frames since the page last settled, whether a sharp still is due, and the last raw frame seen. */
    let run = 0; let needsStill = false; let previous: BrowserFrame | undefined;
    const show = (image: BrowserFrame, isMoving: boolean) => {
      const epoch = entry.frameEpoch ??= randomUUID();
      entry.size = { width: image.width, height: image.height };
      entry.navigationAvailable = !!browser.navigate && image.navigationAvailable === true;
      sendFrame(client, { type: 'frame', requestId: entry.request.id, width: image.width, height: image.height, url: image.url, frameEpoch: epoch, navigationAvailable: entry.navigationAvailable, ...(image.gestures ? { gestures: true } : {}), ...(image.addressInView ? { addressInView: true } : {}) }, image, isMoving);
      maybeReportForm(entry, client, image.url);
    };
    /** Once the page stops moving, one sharper image replaces the last moving one. */
    const sharpen = async () => {
      const seen = moving;
      const due = needsStill;
      if (!due) { run = 0; return; }
      // Defer heavy still capture while the user is actively interacting so
      // tap/type responsiveness is never stalled by a slow full-frame encode.
      const sinceInput = Date.now() - client.lastInputAt;
      if (sinceInput < 280) {
        clearTimeout(settle);
        settle = setTimeout(() => { void sharpen(); }, 280 - sinceInput + 20);
        return;
      }
      needsStill = false;
      run = 0;
      try {
        await waitForRoom(client, isStopped);
        if (!current() || seen !== moving) return;
        const image = await browser.still?.({ webp: client.webp === true });
        if (image && current() && seen === moving && roomFor(client)) {
          show(image, false);
          // Restore high-density idle screencast once settled for raw JPEG streams
          // so lone idle repaints stay crisp without restarting a warm H.264 encoder.
          if (!client.h264 && client.streamTier === 'compact') {
            client.streamTier = 'high';
            browser.setStreamQuality?.('high');
          }
        }
      } catch { /* The next change streams again; a page that moved needs no still. */ }
    };
    const deliver = async (image: BrowserFrame) => {
      if (!current()) return;
      const nativeVideo = image.mime === 'video/h264';
      if (nativeVideo) {
        sawNativeVideo = true;
        if (h264Encoder) { h264Encoder.close(); h264Encoder = undefined; }
      }
      // Taking the sharp still repaints the page, which the browser streams
      // again unchanged. The same image twice in a row is not motion.
      if (!nativeVideo && previous && sameImage(previous, image) && previous.url === image.url && previous.width === image.width && previous.height === image.height) return;
      // Cancel any armed settle timer before awaiting pacing/ack room so a still
      // never fires mid-stream while this newer moving frame is waiting to send.
      clearTimeout(settle);
      const changedView = !previous || previous.url !== image.url || previous.width !== image.width || previous.height !== image.height;
      const recentInput = Date.now() - client.lastInputAt < 1500;
      previous = image;
      // Pace relative to when the previous frame left rather than sleeping
      // blindly after sending, so browser capture overlaps network transfer and phone decode.
      // When acks are on, the byte-budgeted in-flight window + link-adaptive quality pace slow links natively.
      const payloadBytes = image.bytes ? image.bytes.length : Math.floor(image.data.length * 0.75);
      const interactive = Date.now() - client.lastInputAt < 250 && client.ackRttMs <= 40;
      const pace = client.acks
        ? (client.h264 || interactive ? 0 : ackedIntervalMs)
        : Math.max(streamIntervalMs, Math.min(250, payloadBytes / streamBytesPerMs));
      const remaining = pace - (Date.now() - client.streamedAt);
      if (remaining > 0) await sleep(remaining);
      if (!current()) { if (nativeVideo) browser.requestKeyframe?.(); return; }
      if (client.acks && !roomFor(client)) {
        await waitForRoom(client, isStopped);
        if (!current()) { if (nativeVideo) browser.requestKeyframe?.(); return; }
      }
      moving++; run++;
      if (client.desiredTier === 'compact' && client.streamTier !== 'compact' && run >= 2) {
        client.streamTier = 'compact';
        h264Encoder?.setQuality('compact');
        browser.setStreamQuality?.('compact');
      } else if (client.desiredTier === 'high' && client.streamTier !== 'high') {
        client.streamTier = 'high';
        h264Encoder?.setQuality('high');
        browser.setStreamQuality?.('high');
      }
      if (moving === 1 || changedView || run >= 2 || recentInput) needsStill = true;
      if (!nativeVideo && client.h264 && h264Ffmpeg && moving >= 2) {
        h264Encoder ??= createJpegToH264Encoder({ ffmpeg: h264Ffmpeg, quality: client.streamTier });
        h264Encoder.setQuality(client.streamTier);
        const rawBytes = image.bytes ?? Buffer.from(image.data, 'base64');
        const encoded = await h264Encoder.encode(rawBytes);
        if (!current()) {
          // Reference frame was updated inside libx264 but not sent: force a clean keyframe next time.
          if (encoded?.length) h264Encoder?.requestKeyframe();
          return;
        }
        client.streamedAt = Date.now();
        if (encoded?.length) {
          for (const unit of encoded) {
            show({
              ...image,
              bytes: unit.data,
              mime: 'video/h264',
              ...(unit.key ? { key: true } : {}),
              ...(unit.avcC ? { avcC: unit.avcC } : {}),
              codedWidth: unit.codedWidth,
              codedHeight: unit.codedHeight,
            }, true);
          }
        } else {
          show({ ...image, bytes: rawBytes }, true);
        }
      } else {
        client.streamedAt = Date.now();
        show(image, true);
      }
      clearTimeout(settle);
      if (browser.still && needsStill) {
        settle = setTimeout(() => { void sharpen(); }, run >= 2 || recentInput ? settleMs : 180);
      }
      // Only hold back the browser once the in-flight window or socket buffer is full.
      if (client.acks && !roomFor(client)) await waitForRoom(client, isStopped);
      while (!stopped && client.ws.readyState === WebSocket.OPEN && client.ws.bufferedAmount > 128_000 && Date.now() - client.streamedAt < 2000) await sleep(15);
    };
    // Raw JPEG frames coalesce in a 1-slot pre-encoder buffer so stale frames
    // are dropped BEFORE H.264 encoding, and fast links release Chromium's
    // screencast ACK immediately to overlap next-frame capture with encode/send.
    // Already-encoded native H.264 frames (desktop x11grab) are always delivered in order.
    let busy = false;
    let queued: { image: BrowserFrame; done: () => void } | undefined;
    const videoQueue: Array<{ image: BrowserFrame; done: () => void }> = [];
    const canPipeline = (image: BrowserFrame) =>
      image.mime !== 'video/h264' && !stopped && roomFor(client) && client.ws.bufferedAmount <= 128_000;
    const pump = (first: { image: BrowserFrame; done: () => void }) => {
      busy = true;
      void (async () => {
        let next: { image: BrowserFrame; done: () => void } | undefined = first;
        while (next) {
          let ackedEarly = false;
          if (canPipeline(next.image)) {
            ackedEarly = true;
            next.done();
          }
          try { await deliver(next.image); } catch { /* A frame the phone could not take is skipped. */ }
          if (!ackedEarly) next.done();
          if (stopped) { next = undefined; break; }
          if (videoQueue.length) {
            next = videoQueue.shift();
          } else {
            next = queued;
            queued = undefined;
          }
        }
        queued?.done(); queued = undefined;
        while (videoQueue.length) videoQueue.shift()!.done();
        busy = false;
      })();
    };
    const listener = (image: BrowserFrame) => new Promise<void>(resolve => {
      if (image.mime === 'video/h264') {
        if (busy) { videoQueue.push({ image, done: resolve }); return; }
        pump({ image, done: resolve });
        return;
      }
      if (busy) { queued?.done(); queued = { image, done: resolve }; return; }
      pump({ image, done: resolve });
    });
    browser.stream(listener, client.h264 ? { video: 'h264' } : undefined).then(stop => { end = () => { void stop().catch(() => {}); }; if (stopped) end(); }, () => {
      // A browser that cannot stream is still shown with timed captures.
      h264Encoder?.close();
      h264Encoder = undefined;
      if (!stopped) { feed.live = false; end = capture(); }
    });
    return feed;
  }
  /** Opens a request's browser, with the website's saved session if there is one and nothing else has it open. */
  async function openFor(entry: Entry, viewport?: ViewportRequest) {
    if (!entry.opening) {
      if ([...entries.values()].filter(item => item.browser || item.opening).length >= 5) throw new OwnerNotice('Five browser sessions are already open. Complete or expire an existing session first.');
      const saved = entry.cdpUrl ? undefined : profiles.getByOrigin(entry.request.origin);
      entry.profileDir = saved && !profileInUse(saved.dir, entry) ? saved.dir : undefined;
      if (saved && entry.profileDir) {
        entry.profileId = saved.profile.id;
        void profiles.touch(saved.profile.id).catch(() => {});
      }
      if (viewport) lastPhoneViewport = viewport;
      entry.opening = (options.browserFactory ?? openBrowser)({ url: entry.request.url, cdpUrl: entry.cdpUrl, allowLocalUrls: !!options.allowLocalUrls, ...(viewport ? { viewport } : {}), ...(entry.profileDir ? { profileDir: entry.profileDir } : {}), ...(!options.browserFactory && !entry.cdpUrl && !entry.profileDir && warmPool ? { warmPool } : {}) });
    }
    const opened = await entry.opening;
    entry.opening = undefined;
    entry.browser = opened;
  }
  async function watch(client: Client, id: unknown, requestedViewport?: unknown, stream?: unknown, acks?: unknown, webp?: unknown, h264?: unknown) {
    if (typeof id !== 'string') throw new Error('Choose a valid request.');
    const viewport = viewportOf(requestedViewport);
    const entry = checkEntry(id);
    if (entry.finalizing || entry.draining || entry.inputBarrier || !['approved', 'active'].includes(entry.request.status) || now() >= Date.parse(entry.request.expiresAt)) throw new OwnerNotice('Approve an unexpired request and wait for any previous browser action to finish before opening its browser.');
    if (entry.controller && entry.controller !== client) throw new OwnerNotice('This browser is being controlled on another device.');
    unwatch(client);
    client.watching = id;
    client.binary = stream === true;
    client.acks = stream === true && acks === true;
    client.webp = stream === true && webp === true;
    client.h264 = stream === true && h264 === true && Boolean(h264Ffmpeg);
    // Frames of an earlier view no longer hold this one back.
    client.acked = client.seq;
    client.bytesInFlight = 0;
    entry.controller = client;
    const watching = () => entry.controller === client && active(entry, client) && ['approved', 'active'].includes(entry.request.status);
    try {
      // One that is on its way out is never shown.
      if (entry.closing) { await entry.closing; if (!watching()) return; }
      if (!entry.browser) {
        await openFor(entry, viewport);
        // Wiped while it opened: nobody is shown that session. They get a browser without it.
        if (wiped(entry)) {
          await discardBrowser(entry);
          if (entry.controller || client.watching || !['approved', 'active'].includes(entry.request.status) || entry.finalizing) return;
          entry.controller = client;
          client.watching = id;
          if (!watching()) { unwatch(client); return; }
          await openFor(entry, viewport);
        }
      } else if (viewport) await entry.browser.resize?.(viewport).catch(() => { /* The previous size stays usable. */ });
      if (now() >= Date.parse(entry.request.expiresAt) || ['denied', 'expired'].includes(entry.request.status)) { await closeEntry(entry); return; }
      if (!active(entry, client) || !entry.browser) return;
      // It may have been opened to check a saved session without them.
      if (entry.browser.attend) {
        try { await entry.browser.attend(); } catch (error) { await closeEntry(entry); throw error; }
        if (!watching() || !entry.browser) return;
      }
      entry.request.status = 'active';
      entry.request.updatedAt = new Date(now()).toISOString();
      broadcast();
      const formTask = entry.browser.inspectForm
        ? (() => { client.lastFormUrl = entry.browser.pageUrl; return reportFormState(entry, client, true); })()
        : Promise.resolve();
      await frame(entry, client);
      if (active(entry, client)) client.frames = startFrames(entry, client);
      await formTask;
    } catch (error) {
      unwatch(client); entry.opening = undefined; if (!entry.browser) entry.profileDir = undefined;
      // Five open sessions is not a missing browser: the owner is told which it is.
      throw error instanceof OwnerNotice ? error : error instanceof DestinationError ? new OwnerNotice(error.message) : new OwnerNotice('Unable to open this browser. Install Chromium with npx playwright install chromium, or check the agent CDP connection.');
    }
  }
  /** Ends a request the owner will not sign in to. The agent learns of it, and
   * gets the note, once the browser has closed. */
  async function decline(entry: Entry, note?: string, done?: () => void) {
    entry.request.status = 'denied';
    if (note) entry.declineNote = note;
    entry.request.updatedAt = new Date(now()).toISOString();
    if (entry.controller) unwatch(entry.controller);
    await closeEntry(entry);
    // Answered first: the new list makes the phone drop what it was doing.
    done?.();
    broadcast();
  }
  /** A note is something the owner typed, so it comes over the encrypted socket
   * rather than in an HTTP body a tunnel could read. */
  async function declineWithNote(client: Client, message: Record<string, unknown>) {
    if (stopping || !validClient(client)) return;
    const { requestId, declineId } = message;
    if (typeof requestId !== 'string' || typeof declineId !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(declineId) ||
        Object.keys(message).some(key => !['type', 'requestId', 'declineId', 'note'].includes(key))) throw new Error('Choose a request to decline.');
    const answer = (problem?: string) => send(client, { type: 'declined', requestId, declineId, ok: !problem, ...(problem ? { message: problem } : {}) });
    let note: string;
    try { note = safeText(message.note, 'The note', DECLINE_NOTE_LIMIT, undefined, true); }
    catch (error) { answer((error as Error).message); return; }
    const entry = entries.get(requestId);
    if (!entry) { answer('Request not found.'); return; }
    if (entry.finalizing) { answer('This request is already being handed back.'); return; }
    if (terminal.has(entry.request.status)) { answer('This request has already ended.'); return; }
    if (now() >= Date.parse(entry.request.expiresAt)) { answer('This request has expired.'); return; }
    await decline(entry, note, () => answer());
  }
  async function handleMessage(client: Client, message: Record<string, unknown> | undefined, move?: number) {
    // Receipt can precede a close while an earlier browser operation holds the
    // queue. A retired socket must never reacquire controller ownership later.
    // The phone sends pointer moves faster than a busy page takes them. Only
    // the newest position matters, except one that a press or release follows.
    const superseded = move !== undefined && move !== client.moves && !client.keptMoves.has(move);
    if (move !== undefined) client.keptMoves.delete(move);
    if (stopping || client.ws.readyState !== WebSocket.OPEN) return;
    if (!message) throw new Error('Invalid message.');
    if (!client.authenticated) {
      // A phone that signs its requests opens its socket the same way: a proof
      // bound to the handshake it sends, never its key.
      const proved = message.type === 'auth' && message.token === undefined && typeof message.device === 'string' && typeof message.proof === 'string';
      if (message.type !== 'auth' || (!proved && typeof message.token !== 'string')) { client.ws.close(4001, 'Authentication required'); return; }
      let master = false;
      let device: ReturnType<typeof devices.authenticate>;
      if (proved) {
        const hello = message.e2ee && typeof message.e2ee === 'object' && !Array.isArray(message.e2ee) ? message.e2ee as Record<string, unknown> : undefined;
        if (!hello || !isValidE2eePublicKey(hello.publicKey) || !isValidE2eePublicKey(hello.ephemeralPublicKey) || !isValidE2eeNonce(hello.nonce)) { client.ws.close(4003, 'Invalid encrypted handshake'); return; }
        device = devices.prove(message.device, socketProofMessage(message.device as string, hello.publicKey, hello.ephemeralPublicKey, hello.nonce), message.proof);
        // The handshake is what shows it is that phone, so its key must be pinned.
        if (!device?.e2eePublicKey) { client.ws.close(4001, 'Authentication required'); return; }
        // A copy of an earlier handshake could still hold a place, so each is good once.
        if (!freshProof(`socket:${device.id}:${hello.nonce}`)) { client.ws.close(authTimeoutCode, 'Handshake already used'); return; }
        if (!devices.requiresProof(device.id)) await devices.requireProof(device.id);
      } else {
        master = equalToken(message.token as string, options.ownerToken);
        if (master && !client.local) { client.ws.close(4001, 'Owner key works only on this computer'); return; }
        device = !master && !equalToken(message.token as string, options.agentToken) ? devices.authenticate(message.token as string) : undefined;
        // Without a pinned encryption key, a key that should never travel would
        // be enough to watch and type. 4026 leaves an older page paired.
        if (device && devices.requiresProof(device.id) && !device.e2eePublicKey) { client.ws.close(4026, 'Reload Keep Safe on this phone'); return; }
        if (device && !device.e2eePublicKey && client.proxied) { client.ws.close(4003, 'Encrypted channel required'); return; }
      }
      if (!master && !device) { client.ws.close(4001, 'Authentication required'); return; }
      // Counted when it authenticates, so sockets that waited together cannot pass the limit.
      if ([...clients].filter(other => other.authenticated).length >= authenticatedSockets) { client.ws.close(1013, 'Too many connections'); return; }
      const pinnedKey = device?.e2eePublicKey;
      const requestedE2ee = message.e2ee;
      if (pinnedKey || requestedE2ee !== undefined) {
        if (!requestedE2ee || typeof requestedE2ee !== 'object' || Array.isArray(requestedE2ee)) {
          client.ws.close(4003, 'Encrypted channel required'); return;
        }
        const hello = requestedE2ee as Record<string, unknown>;
        if (
          hello.version !== E2EE_VERSION ||
          !isValidE2eePublicKey(hello.publicKey) ||
          !isValidE2eePublicKey(hello.ephemeralPublicKey) ||
          !isValidE2eeNonce(hello.nonce)
        ) {
          client.ws.close(4003, 'Invalid encrypted handshake'); return;
        }
        if (pinnedKey && hello.publicKey !== pinnedKey) {
          client.ws.close(4003, 'Device encryption key mismatch'); return;
        }
        try {
          const ephem = await takeEphemeralKeyPair();
          const serverNonce = randomNonce();
          const session = await deriveE2eeSession({
            role: 'server',
            deviceId: device?.id ?? 'master',
            localStaticPrivate: e2eeKeys.privateKey,
            remoteStaticPublic: hello.publicKey,
            localEphemeralPrivate: ephem.privateKey,
            remoteEphemeralPublic: hello.ephemeralPublicKey,
            bridgePublicKey: e2eeKeys.publicKey,
            devicePublicKey: hello.publicKey,
            clientNonce: hello.nonce,
            serverNonce,
          });
          if (stopping || client.ws.readyState !== WebSocket.OPEN) return;
          client.e2ee = session;
          client.authenticated = true;
          client.master = master;
          client.deviceId = device?.id;
          clearTimeout(client.timer);
          // Handshake confirmation goes out first, then `ready` and every subsequent message are encrypted.
          client.ws.send(JSON.stringify({ type: 'e2ee-ready', version: E2EE_VERSION, ephemeralPublicKey: ephem.publicKey, nonce: serverNonce }));
          send(client, { type: 'ready', info, requests: list(), now: new Date(now()).toISOString() });
          if (!stopping && warmPool) setImmediate(() => { if (!stopping) warmPool.prime(lastPhoneViewport); });
          return;
        } catch {
          client.ws.close(4003, 'Encrypted channel setup failed'); return;
        }
      }
      client.authenticated = true;
      client.master = master;
      client.deviceId = device?.id;
      clearTimeout(client.timer);
      send(client, { type: 'ready', info, requests: list(), now: new Date(now()).toISOString() });
      if (!stopping && warmPool) setImmediate(() => { if (!stopping) warmPool.prime(lastPhoneViewport); });
      return;
    }
    if (!validClient(client)) return;
    if (message.type === 'watch') { await watch(client, message.requestId, message.viewport, message.stream, message.acks, message.webp, message.h264); return; }
    if (message.type === 'unwatch') { unwatch(client); return; }
    if (message.type === 'rtc-offer' || message.type === 'rtc-ice' || message.type === 'rtc-close') {
      const requestId = typeof message.requestId === 'string' ? message.requestId : '';
      const entry = client.watching && client.watching === requestId ? entries.get(requestId) : undefined;
      if (!entry || !active(entry, client)) {
        if (requestId) send(client, { type: 'rtc-unavailable', requestId, reason: 'Open an approved session before starting WebRTC.' });
        return;
      }
      if (message.type === 'rtc-close') {
        client.rtc?.close();
        client.rtc = undefined;
        return;
      }
      if (!options.rtcPeerFactory) {
        send(client, { type: 'rtc-unavailable', requestId, reason: 'WebRTC peer transport is not enabled on this bridge; using WebSocket.' });
        return;
      }
      if (message.type === 'rtc-offer') {
        if (!validRtcSdp(message.sdp)) throw new Error('Invalid WebRTC offer.');
        client.rtc?.close();
        client.rtc = undefined;
        try {
          const peer = await options.rtcPeerFactory({
            onIceCandidate: candidate => {
              if (active(entry, client)) send(client, { type: 'rtc-ice', requestId, ...candidate });
            },
            onMessage: raw => {
              let parsed: Record<string, unknown> | undefined;
              try {
                const value: unknown = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
                if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
              } catch { return; }
              if (parsed?.type === 'frame-ack') { if (client.authenticated && validClient(client)) acknowledge(client, parsed.seq); return; }
              if (parsed) {
                client.operations = client.operations.then(() => handleMessage(client, parsed)).catch(() => {});
              }
            },
            onClose: () => { if (client.rtc === peer) client.rtc = undefined; },
          });
          client.rtc = peer;
          const answer = await peer.acceptOffer(message.sdp);
          if (active(entry, client) && client.rtc === peer) send(client, { type: 'rtc-answer', requestId, sdp: answer });
          else peer.close();
        } catch {
          client.rtc?.close();
          client.rtc = undefined;
          send(client, { type: 'rtc-unavailable', requestId, reason: 'WebRTC negotiation failed; falling back to WebSocket.' });
        }
        return;
      }
      if (!validRtcCandidate(message.candidate)) throw new Error('Invalid WebRTC ICE candidate.');
      await client.rtc?.addIceCandidate({
        candidate: message.candidate,
        sdpMid: typeof message.sdpMid === 'string' || message.sdpMid === null ? message.sdpMid : undefined,
        sdpMLineIndex: typeof message.sdpMLineIndex === 'number' || message.sdpMLineIndex === null ? message.sdpMLineIndex : undefined,
      }).catch(() => {});
      return;
    }
    const entry = client.watching ? entries.get(client.watching) : undefined;
    if (!entry?.browser || !active(entry, client)) throw new Error('Open an approved session before sending input.');
    let operation: Promise<void>;
    if (message.type === 'navigate') {
      if (typeof message.navigationId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(message.navigationId) ||
          !['back', 'forward', 'reload'].includes(message.direction as string) ||
          Object.keys(message).some(key => !['type', 'direction', 'navigationId'].includes(key))) throw new Error('Choose a valid browser navigation.');
      const browser = entry.browser;
      const epoch = entry.frameEpoch = randomUUID();
      entry.size = undefined;
      const supported = !!browser.navigate && entry.navigationAvailable === true;
      entry.navigationAvailable = false;
      entry.navigating = true;
      operation = Promise.resolve().then(async () => {
        let ok = false; let notice = 'The website could not be navigated. Check the new image before trying again.';
        try {
          if (!supported) throw new Error('Navigation is unavailable.');
          await browser.navigate!(message.direction as 'back' | 'forward' | 'reload');
          ok = true;
        } catch (error) {
          if (!supported) notice = 'Navigation is available only in a managed Keep Safe browser.';
          else if (error instanceof BrowserNavigationError) notice = error.reason === 'form'
            ? 'Navigation was blocked to avoid repeating a form submission. Use the website controls instead.'
            : error.reason === 'history' ? 'There is no available page in that direction.'
            : error.reason === 'timeout' ? 'Navigation took too long and was stopped. Check the new image before trying again.'
            : error.reason === 'changed' ? 'The browser changed during navigation. Check the new image before trying again.' : notice;
        } finally { entry.navigating = false; }
        if (active(entry, client) && entry.frameEpoch === epoch) {
          send(client, { type: 'navigated', requestId: entry.request.id, navigationId: message.navigationId as string, frameEpoch: epoch, ok, ...(!ok ? { message: notice } : {}) });
          client.frames?.resetVideo?.(false);
          const tasks: Promise<void>[] = [frame(entry, client)];
          if (ok && browser.inspectForm) {
            client.lastFormUrl = browser.pageUrl;
            tasks.unshift(reportFormState(entry, client, true));
          }
          await Promise.all(tasks);
        }
      });
    } else if (message.type === 'inspect-form') {
      if (Object.keys(message).some(key => key !== 'type')) throw new Error('Invalid form inspection request.');
      if (!entry.browser.inspectForm) throw new Error('This browser does not support guided form sign-in.');
      operation = reportFormState(entry, client, true);
    } else if (message.type === 'form-submit') {
      if (typeof message.submitId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(message.submitId) ||
          !Array.isArray(message.values) || message.values.length < 1 || message.values.length > 4 ||
          (message.expectedOrigin !== undefined && (typeof message.expectedOrigin !== 'string' || message.expectedOrigin.length > 2048)) ||
          Object.keys(message).some(key => !['type', 'submitId', 'values', 'expectedOrigin'].includes(key))) {
        throw new Error('Provide valid sign-in form values.');
      }
      const values: FormSubmitValue[] = [];
      for (const item of message.values) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Provide valid sign-in form values.');
        const record = item as Record<string, unknown>;
        if (typeof record.kind !== 'string' || !formFieldKinds.has(record.kind as FormFieldKind) ||
            typeof record.value !== 'string' || record.value.length < 1 || record.value.length > 4096 ||
            Object.keys(record).some(key => !['kind', 'value'].includes(key))) {
          throw new Error('Provide valid sign-in form values.');
        }
        values.push({ kind: record.kind as FormFieldKind, value: record.value });
      }
      if (!entry.browser.submitForm) throw new Error('This browser does not support guided form sign-in.');
      clearTimeout(client.formTimer);
      client.formTimer = undefined;
      client.lastInputAt = Date.now();
      const submitId = message.submitId;
      const expectedOrigin = message.expectedOrigin;
      const browser = entry.browser;
      // Nothing is typed unless the phone says which site its owner was shown.
      // Older phone pages left it out for a Chrome window.
      operation = (expectedOrigin ? browser.submitForm!(values, expectedOrigin)
        : Promise.resolve(browser.inspectForm?.() ?? { stage: 'browser' as const, origin: '', fields: [] }).then(state => ({ ok: false, message: 'Nothing was typed, because this page did not say which website it is for. Reload Keep Safe on your phone and try again.', state }))
      ).then(result => {
        if (!active(entry, client)) return;
        client.lastFormState = JSON.stringify(result.state);
        client.lastFormUrl = entry.browser?.pageUrl;
        send(client, { type: 'form-result', requestId: entry.request.id, submitId, ok: result.ok, ...(result.message ? { message: result.message } : {}), state: result.state });
      });
    } else if (message.type === 'form-sso') {
      if (typeof message.submitId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(message.submitId) ||
          typeof message.provider !== 'string' || !ssoProviders.has(message.provider as SsoProvider) ||
          (message.expectedOrigin !== undefined && (typeof message.expectedOrigin !== 'string' || message.expectedOrigin.length > 2048)) ||
          Object.keys(message).some(key => !['type', 'submitId', 'provider', 'expectedOrigin'].includes(key))) {
        throw new Error('Choose a supported sign-in provider.');
      }
      if (!entry.browser.clickSso) throw new Error('This browser does not support automatic social sign-in.');
      const submitId = message.submitId;
      const provider = message.provider as SsoProvider;
      const expectedOrigin = message.expectedOrigin;
      const browser = entry.browser;
      operation = (expectedOrigin ? browser.clickSso!(provider, expectedOrigin)
        : Promise.resolve(browser.inspectForm?.() ?? { stage: 'browser' as const, origin: '', fields: [] }).then(state => ({ ok: false, message: 'Could not continue, because this page did not say which website it is for. Reload Keep Safe on your phone and try again.', state }))
      ).then(result => {
        if (!active(entry, client)) return;
        client.lastFormState = JSON.stringify(result.state);
        client.lastFormUrl = entry.browser?.pageUrl;
        send(client, { type: 'form-result', requestId: entry.request.id, submitId, ok: result.ok, ...(result.message ? { message: result.message } : {}), state: result.state });
      });
    } else if (message.type === 'fill') {
      if (typeof message.fillId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(message.fillId) ||
          typeof message.value !== 'string' || message.value.length < 1 || message.value.length > 4096 || typeof message.secret !== 'boolean' ||
          typeof message.expectedOrigin !== 'string' || !message.expectedOrigin || message.expectedOrigin.length > 2048 ||
          Object.keys(message).some(key => !['type', 'fillId', 'value', 'secret', 'expectedOrigin'].includes(key))) throw new Error('Choose a valid saved login.');
      const { fillId, value, secret, expectedOrigin } = message as { fillId: string; value: string; secret: boolean; expectedOrigin: string };
      const browser = entry.browser;
      operation = Promise.resolve(browser.fillField?.(value, secret, expectedOrigin) ?? { ok: false, message: 'This browser does not fill saved logins.' }).then(result => {
        if (active(entry, client)) send(client, { type: 'fill-result', requestId: entry.request.id, fillId, ok: result.ok, ...(result.message ? { message: result.message } : {}) });
      });
    } else if (message.type === 'inspect-controls') {
      if (typeof message.inspectionId !== 'string' || !/^[a-f0-9-]{36}$/.test(message.inspectionId)) throw new Error('Choose a valid page control inspection.');
      if (!entry.browser.inspectControls) throw new Error('This browser does not support page controls. Update the bridge or use the live browser keys.');
      // Older dashboards cannot label embedded origins. Keep their inspection
      // main-only unless the client explicitly requests frame-aware results.
      operation = entry.browser.inspectControls({ includeFrames: message.includeFrames === true }).then(snapshot => {
        if (active(entry, client)) send(client, { type: 'controls', requestId: entry.request.id, inspectionId: message.inspectionId as string, snapshot });
      });
    } else if (message.type === 'tab' || message.type === 'close-tab') {
      if (typeof message.tabId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(message.tabId) || Object.keys(message).some(key => !['type', 'tabId'].includes(key))) throw new Error('Choose a window from the current list.');
      const browser = entry.browser;
      if (!browser.selectTab || !browser.closeTab) throw new Error('This browser has a single window.');
      // The page under the owner's finger is about to change.
      entry.size = undefined;
      operation = message.type === 'tab' ? browser.selectTab(message.tabId) : browser.closeTab(message.tabId);
    } else if (message.type === 'copy-selection') {
      if (typeof message.copyId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(message.copyId) || Object.keys(message).some(key => !['type', 'copyId'].includes(key))) throw new Error('Invalid copy request.');
      if (!entry.browser.selection) throw new Error('This browser cannot copy a selection.');
      // Sent once to the phone that asked, and kept nowhere.
      operation = entry.browser.selection().then(text => {
        if (active(entry, client)) send(client, { type: 'selection', requestId: entry.request.id, copyId: message.copyId as string, text: typeof text === 'string' ? text.slice(0, 4096) : '' });
      });
    } else if (message.type === 'resize') {
      const viewport = viewportOf({ width: message.width, height: message.height, ...(message.scale !== undefined ? { scale: message.scale } : {}) });
      const browser = entry.browser;
      if (!browser.resize) return;
      entry.size = undefined;
      operation = Promise.resolve(browser.resize(viewport!)).then(() => {});
    } else {
      if (message.type === 'click') {
        if (typeof message.x !== 'number' || typeof message.y !== 'number' || !Number.isFinite(message.x) || !Number.isFinite(message.y) || !entry.size || message.x < 0 || message.y < 0 || message.x > entry.size.width || message.y > entry.size.height) throw new Error('Invalid tap coordinates.');
      } else if (message.type === 'scroll') {
        if (![message.deltaX, message.deltaY].every(value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 3000)) throw new Error('Invalid scroll distance.');
        if ((Object.hasOwn(message, 'x') || Object.hasOwn(message, 'y')) &&
            (typeof message.x !== 'number' || typeof message.y !== 'number' || !Number.isFinite(message.x) || !Number.isFinite(message.y) || !entry.size || message.x < 0 || message.y < 0 || message.x > entry.size.width || message.y > entry.size.height)) throw new Error('Invalid scroll coordinates.');
      } else if (message.type === 'touch' || message.type === 'mouse') {
        if (!(message.type === 'touch' ? ['start', 'move', 'end', 'cancel'] : ['down', 'move', 'up', 'cancel']).includes(message.phase as string) ||
            (message.tap !== undefined && typeof message.tap !== 'boolean') ||
            (message.t !== undefined && (message.type !== 'touch' || typeof message.t !== 'number' || !Number.isFinite(message.t) || message.t < 0)) ||
            Object.keys(message).some(key => !['type', 'phase', 'x', 'y', 'tap', 't'].includes(key))) throw new Error('Invalid pointer input.');
        // A cancel only lets go, so it is accepted while the page is being resized.
        const finite = typeof message.x === 'number' && typeof message.y === 'number' && Number.isFinite(message.x) && Number.isFinite(message.y);
        if (!finite || (message.phase !== 'cancel' && (!entry.size || (message.x as number) < 0 || (message.y as number) < 0 || (message.x as number) > entry.size.width || (message.y as number) > entry.size.height))) throw new Error('Invalid pointer coordinates.');
        if (superseded) return;
      } else if (message.type === 'text') {
        if (typeof message.text !== 'string' || !message.text.length || message.text.length > 4096) throw new Error('Text must contain 1–4096 characters.');
      } else if (message.type === 'key') {
        if (typeof message.key !== 'string' || !allowedKeys.has(message.key)) throw new Error('Unsupported key.');
      } else if (message.type === 'focus') {
        if (typeof message.snapshotId !== 'string' || typeof message.controlId !== 'string' || !/^[a-f0-9-]{36}$/.test(message.snapshotId) || !/^[a-f0-9-]{36}$/.test(message.controlId)) throw new Error('Refresh page controls before choosing a field.');
      } else throw new Error('Unknown message type.');
      operation = entry.browser.input(message as { type: string; [key: string]: unknown }).then(result => {
        if (!active(entry, client)) return;
        if (message.type === 'focus') send(client, { type: 'focused', requestId: entry.request.id, snapshotId: message.snapshotId as string, controlId: message.controlId as string });
        // Tells the phone whether to raise its keyboard. Carries no field value.
        if (result && typeof result.editable === 'boolean') send(client, { type: 'editable', requestId: entry.request.id, editable: result.editable, ...(result.editable && result.kind && editableKinds.has(result.kind) ? { kind: result.kind } : {}) });
      });
    }
    client.idle = 0;
    if (['click', 'scroll', 'touch', 'mouse', 'text', 'key', 'focus', 'tab', 'close-tab', 'form-submit', 'form-sso', 'fill', 'navigate'].includes(message.type as string)) {
      client.lastInputAt = Date.now();
      if ((message.type === 'scroll' || (message.type === 'touch' && message.phase === 'move')) &&
          client.streamTier !== client.desiredTier && entry.browser.setStreamQuality) {
        client.streamTier = client.desiredTier;
        entry.browser.setStreamQuality(client.streamTier);
      }
    }
    // Show the result of this action without waiting for the next capture tick.
    // A live stream already sends every repaint.
    if (!client.frames?.live) void operation.then(() => frame(entry, client), () => {});
    // Keep the barrier on the request as well as the socket: closing a phone must
    // not orphan a keyboard operation that is still executing in Chromium.
    const barrier = Promise.allSettled([entry.inputBarrier ?? Promise.resolve(), operation]).then(() => {});
    entry.inputBarrier = barrier;
    void barrier.then(() => { if (entry.inputBarrier === barrier) entry.inputBarrier = undefined; });
    await operation;
  }
  const httpRates = new Map<string, { at: number; count: number }>();
  function rate(request: IncomingMessage, principal?: string) {
    // A tunnel puts callers behind one loopback address. Invalid credentials must
    // not consume the separate buckets used by legitimate owners and agents.
    const key = principal ?? `unauthenticated:${request.socket.remoteAddress ?? 'local'}`;
    const limit = principal ? 300 : 60;
    const current = httpRates.get(key);
    if (!current || Date.now() - current.at > 60_000) httpRates.set(key, { at: Date.now(), count: 1 });
    else if (++current.count > limit) throw new HttpError(429, 'Too many requests. Try again shortly.');
    if (httpRates.size > 100) for (const [address, entry] of httpRates) if (Date.now() - entry.at > 60_000) httpRates.delete(address);
  }
  function json(response: ServerResponse, status: number, data: unknown) { response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); response.end(JSON.stringify(data)); }
  async function notify(request: LoginRequest) {
    if (!options.vapid) return;
    let pruned = false;
    // The notification also carries where this computer is now, so a phone
    // finds it again after the public address changed. Push encrypts it.
    const address = options.link?.url();
    await Promise.all([...subscriptions.values()].map(async subscription => {
      if (subscription.deviceId && !devices.active(subscription.deviceId)) return;
      try {
        await webpush.sendNotification(subscription, JSON.stringify({ body: `${new URL(request.url).host} · ${request.agent}: ${request.title}`, notificationIntent: { version: 1, requestId: request.id, sourceKey: options.vapid!.publicKey }, ...(address ? { bridge: address } : {}) }), { vapidDetails: { subject: 'mailto:keep-safe@localhost.invalid', ...options.vapid! }, TTL: 600, timeout: 5000, agent: pushTransport.agent });
      } catch (error) {
        // A delayed response must not remove a newer enrollment or a migration
        // to another owner principal using the same browser subscription.
        if ([404, 410].includes((error as { statusCode?: number } | null)?.statusCode ?? 0) && subscriptions.get(subscription.endpoint) === subscription) {
          subscriptions.delete(subscription.endpoint); pruned = true;
        }
      }
    }));
    if (pruned) await persistSubscriptions();
  }
  function disconnectDevice(id: string) {
    for (const client of clients) if (client.deviceId === id) { unwatch(client); client.ws.close(4001, 'Phone pairing expired or revoked'); }
    for (const [endpoint, subscription] of subscriptions) if (subscription.deviceId === id) subscriptions.delete(endpoint);
  }
  /** Nonces of proofs already accepted, until their time can no longer pass. */
  const usedProofs = new Map<string, number>();
  function freshProof(key: string) {
    const time = now();
    if (usedProofs.size > 1000) for (const [used, until] of usedProofs) if (until <= time) usedProofs.delete(used);
    if (usedProofs.has(key)) return false;
    if (usedProofs.size >= 50_000) throw new HttpError(429, 'Too many requests. Try again shortly.');
    usedProofs.set(key, time + 2 * REQUEST_PROOF_WINDOW_MS);
    return true;
  }
  /** The phone a signed request comes from, if the proof holds. It covers the
   * method, the path, the time, a nonce and the body, so it is good once. */
  async function provenDevice(request: IncomingMessage, url: URL) {
    const proof = parseRequestProof(request.headers.authorization);
    if (!proof) return undefined;
    const body = request.method === 'POST' ? await rawBody(request) : Buffer.alloc(0);
    const message = requestProofMessage(request.method ?? 'GET', url.pathname + url.search, proof.time, proof.nonce, createHash('sha256').update(body).digest('hex'));
    const device = devices.prove(proof.deviceId, message, proof.signature);
    if (!device) return undefined;
    // Only a phone that proved itself learns this computer's time.
    if (Math.abs(proof.time - now()) > REQUEST_PROOF_WINDOW_MS) throw new HttpError(401, 'This phone\u2019s clock is too far from this computer\u2019s. Check the time on both.', { proof: 'clock', now: new Date(now()).toISOString() });
    if (!freshProof(`request:${device.id}:${proof.nonce}`)) throw new HttpError(409, 'This request was already received.');
    if (!devices.requiresProof(device.id)) await devices.requireProof(device.id);
    return device;
  }
  const staticTypes: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' };
  const compressibleExts = new Set(['.html', '.js', '.css', '.json', '.svg', '.webmanifest']);
  let cachedStaticRoot: string | undefined;
  const staticCache = new Map<string, { content: Buffer; gzip?: Buffer; contentType: string; mtimeMs: number; immutable: boolean }>();
  let stopping = false;
  const handler = (request: IncomingMessage, response: ServerResponse) => { void (async () => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    const origin = request.headers.origin;
    if (origin && !allowedOrigin(origin)) throw new HttpError(403, 'This app origin is not allowed.');
    if (origin) { response.setHeader('Access-Control-Allow-Origin', origin); response.setHeader('Vary', 'Origin'); }
    response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
    const url = requestAddress(request);
    if (!url) throw new HttpError(400, 'Malformed URL path.');
    if (url.pathname === '/api/health' && request.method === 'GET') { json(response, 200, { ok: true }); return; }
    if (!url.pathname.startsWith('/api/')) {
      if (request.method !== 'GET' || !options.staticDir) throw new HttpError(404, 'Not found.');
      const root = resolve(options.staticDir);
      let pathname: string;
      try { pathname = decodeURIComponent(url.pathname); } catch { throw new HttpError(400, 'Malformed URL path.'); }
      const candidate = resolve(root, `.${pathname}`);
      if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) throw new HttpError(404, 'Not found.');
      let cached = staticCache.get(candidate);
      if (cached && !cached.immutable) {
        try {
          const infoStat = await stat(candidate);
          if (!infoStat.isFile() || infoStat.mtimeMs !== cached.mtimeMs) cached = undefined;
        } catch { cached = undefined; }
      }
      if (!cached) {
        let file = candidate;
        let fileStat: Awaited<ReturnType<typeof stat>> | undefined;
        try {
          const s = await stat(file);
          if (s.isFile()) fileStat = s;
          else file = resolve(root, 'index.html');
        } catch { file = resolve(root, 'index.html'); }
        let content: Buffer;
        try {
          const canonicalRoot = cachedStaticRoot ??= await realpath(root);
          const canonicalFile = await realpath(file);
          if (!canonicalFile.startsWith(`${canonicalRoot}${sep}`)) throw new Error('File outside frontend directory.');
          if (!fileStat) fileStat = await stat(canonicalFile);
          content = await readFile(canonicalFile);
        } catch { throw new HttpError(404, 'Build the web app with npm run build:web first.'); }
        const ext = extname(file);
        const contentType = staticTypes[ext] ?? 'application/octet-stream';
        const gzip = compressibleExts.has(ext) && content.length >= 512 ? gzipSync(content, { level: 6 }) : undefined;
        const immutable = file === candidate && /^\/assets\/[^/]+-[A-Za-z0-9_-]{6,}\.(js|css)$/.test(pathname);
        const built = { content, gzip, contentType, mtimeMs: Number(fileStat.mtimeMs), immutable };
        if (staticCache.size < 64) staticCache.set(candidate, built);
        cached = built;
      }
      if (cached.immutable) response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      response.setHeader('Content-Type', cached.contentType);
      // Older WebKit does not treat 'self' as covering ws:, so a tailnet-hosted
      // page names its own socket origin when the Host header is a plain host.
      const host = request.headers.host;
      const ownSocket = host && /^[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/.test(host) ? ` ws://${host}` : '';
      // The same headers as the hosted app, so a phone that loads the app from
      // this computer is protected the same way.
      for (const [name, value] of Object.entries(pageSecurityHeaders(ownSocket))) response.setHeader(name, value);
      const acceptEncoding = request.headers['accept-encoding'];
      if (cached.gzip && typeof acceptEncoding === 'string' && acceptEncoding.includes('gzip')) {
        response.setHeader('Content-Encoding', 'gzip');
        response.setHeader('Vary', origin ? 'Origin, Accept-Encoding' : 'Accept-Encoding');
        response.end(cached.gzip); return;
      }
      response.end(cached.content); return;
    }
    // Pairing by one-time code. The code is the only credential here, so both
    // routes share the unauthenticated rate bucket and count wrong guesses.
    if (url.pathname === '/api/pair/status' && request.method === 'POST') {
      const body = await jsonBody(request);
      const found = pairingFrom(request, body.code);
      const state: PairingState = !found || (!found.item.claimed && now() >= found.item.expiresAt) ? 'expired' : found.item.claimed ? 'claimed' : 'waiting';
      const link = found && state === 'waiting' ? pairingLink(found.code) : undefined;
      json(response, 200, { state, ...(found?.item.claimed ? { name: found.item.claimed.name } : {}), ...(found && state === 'waiting' ? { expiresAt: new Date(found.item.expiresAt).toISOString(), ...(link ? { link } : {}) } : {}) }); return;
    }
    if (url.pathname === '/api/pair' && request.method === 'POST') {
      const body = await jsonBody(request);
      const found = pairingFrom(request, body.code);
      const name = safeText(body.name, 'Device name', 80, 'Phone');
      const e2eePublicKey = body.e2eePublicKey === undefined ? undefined : (isValidE2eePublicKey(body.e2eePublicKey) ? body.e2eePublicKey : (() => { throw new HttpError(400, 'Invalid device encryption key.'); })());
      // A phone that can open it gets its new key encrypted to its own public
      // key, so the tunnel that carries this answer never sees the key itself.
      const sealed = body.sealed === true && !!e2eePublicKey;
      if (!found || found.item.claimed || now() >= found.item.expiresAt) throw new HttpError(401, 'This pairing code is not valid any more. Create a fresh one on your computer.');
      // Single use: mark before the first await so a second claim cannot race it.
      const claim = { name, at: now() };
      found.item.claimed = claim;
      // A phone that is already paired and scans again keeps its key: only
      // the address it uses changes. It proves the key instead of sending it.
      const again = body.device && typeof body.device === 'object' && !Array.isArray(body.device) ? body.device as Record<string, unknown> : undefined;
      // It names the address it was given, and this bridge answers only for its
      // own. Someone in between, who passes both on, is left with an answer for
      // an address that is not theirs. A phone page from before this names none.
      const address = again?.address;
      const proven = !again || (address !== undefined && !ownAddress(address)) ? undefined
        : devices.prove(again.id, `keep-safe-relink:${found.code}${address === undefined ? '' : `:${String(address)}`}`, again.proof);
      // A phone that lost its encryption key holds its old key but brings a new
      // encryption key. Its old pairing can never connect again, and refusing
      // left it stuck at every scan: it is paired afresh, in place of the old one.
      // Only if its old key signs the new encryption key too: the first proof
      // does not cover it, and someone in between who swapped it would otherwise
      // get a key sealed to them and push the phone out in the same step.
      const changed = !!(proven && e2eePublicKey && proven.e2eePublicKey && proven.e2eePublicKey !== e2eePublicKey);
      const replaced = changed && address !== undefined && devices.prove(again!.id, `keep-safe-relink-key:${found.code}:${String(address)}:${e2eePublicKey}`, again!.keyProof) ? proven : undefined;
      if (changed && !replaced) {
        if (found.item.claimed === claim) found.item.claimed = undefined;
        throw new HttpError(403, 'Device encryption key mismatch.');
      }
      const known = replaced ? undefined : proven;
      if (replaced) claim.name = replaced.name;
      if (known) {
        if (e2eePublicKey && !known.e2eePublicKey) await devices.setE2eePublicKey(known.id, e2eePublicKey);
        claim.name = known.name;
        pairingFailures = 0;
        const answer = address === undefined ? undefined : devices.answer(known.id, `keep-safe-relinked:${found.code}:${String(address)}:${e2eeKeys.publicKey}`);
        json(response, 200, { device: e2eePublicKey ? { ...known, e2eePublicKey } : known, relinked: true, ...(answer ? { proof: answer } : {}), info }); return;
      }
      // A phone that can open a sealed key signs its requests from the start, so
      // its key is never accepted as a bearer token, wherever it might turn up.
      const pairing = devicePairing.then(() => devices.pair(replaced?.name ?? name, e2eePublicKey, sealed, replaced?.id));
      devicePairing = pairing.then(() => {}, () => {});
      let pairedId: string | undefined;
      try {
        const paired = await pairing;
        pairedId = paired.device.id;
        const answer = sealed && e2eePublicKey
          ? { device: paired.device, sealedToken: await sealPairingSecret({ localStaticPrivate: e2eeKeys.privateKey, remoteStaticPublic: e2eePublicKey, bridgePublicKey: e2eeKeys.publicKey, devicePublicKey: e2eePublicKey, deviceId: paired.device.id, code: found.code }, paired.token) }
          : paired;
        pairingFailures = 0;
        // Signed with the old key, which only this computer and the phone hold,
        // so the phone knows this is the computer it paired with, not another.
        const same = replaced ? devices.answer(replaced.id, `keep-safe-replaced:${found.code}:${String(address)}:${e2eeKeys.publicKey}`) : undefined;
        if (replaced && devices.remove(replaced.id)) {
          disconnectDevice(replaced.id);
          await devices.persist().catch(() => {}); await persistSubscriptions().catch(() => {});
        }
        json(response, 201, { ...answer, ...(same ? { replaced: true, proof: same } : {}), info });
      } catch (error) {
        // A phone that never received its key must not stay paired.
        if (pairedId && devices.remove(pairedId)) await devices.persist().catch(() => {});
        if (found.item.claimed === claim) found.item.claimed = undefined;
        throw new HttpError(/already paired/.test((error as Error).message) ? 429 : 500, /already paired/.test((error as Error).message) ? (error as Error).message : 'The phone could not be paired. Try again.');
      }
      return;
    }
    const proven = usesRequestProof(request.headers.authorization) ? await provenDevice(request, url) : undefined;
    const token = proven ? undefined : authorization(request);
    const master = equalToken(token, options.ownerToken);
    const agent = equalToken(token, options.agentToken);
    // The owner key can pair phones. It is used on this computer and never
    // needs to cross a tunnel or a tailnet, so a copy that does is refused.
    if (master && !onThisComputer(request)) { rate(request); throw new HttpError(403, ownerKeyHere); }
    // The agent key is handed a loopback debugging address, of no use to anyone
    // elsewhere. A copy that arrives through a tunnel was leaked: it could only
    // put sign-in requests on the owner's phone and read where they ended.
    if (agent && !onThisComputer(request)) { rate(request); throw new HttpError(403, agentKeyHere); }
    const bearer = !proven && !master && !agent ? devices.authenticate(token) : undefined;
    // A phone that signs its requests never sends its key. One that arrives
    // anyway was copied from somewhere. 426, not 401: an older page of the app
    // still open on that phone must not take it as the pairing ending.
    if (bearer && devices.requiresProof(bearer.id)) { rate(request); throw new HttpError(426, 'Reload Keep Safe on this phone to continue.'); }
    // A phone paired before encryption, or by a page without Web Crypto (a
    // plain-HTTP tailnet address), has no pinned key. Its typing would cross a
    // tunnel in the clear, so it is served directly only.
    if (bearer && !bearer.e2eePublicKey && throughProxy(request)) { rate(request); throw new HttpError(403, pairAgainEncrypted); }
    const device = proven ?? bearer;
    const owner = master || !!device;
    rate(request, master ? 'owner:master' : agent ? 'agent' : device ? `owner:${device.id}` : undefined);
    if (!owner && !agent) throw new HttpError(401, 'A valid bridge token is required.');
    const requireOwner = () => { if (!owner) throw new HttpError(403, 'Owner access is required.'); if (!master && (!device || !devices.active(device.id, true))) throw new HttpError(401, 'Phone pairing expired or revoked.'); };
    await expire();
    if (owner) requireOwner();
    if (url.pathname === '/api/devices' && request.method === 'GET') { requireOwner(); json(response, 200, { devices: devices.list(device?.id) }); return; }
    if (url.pathname === '/api/devices' && request.method === 'POST') {
      if (!master) throw new HttpError(403, 'Use the original private pairing link to pair a new phone.');
      const body = await jsonBody(request);
      if (!equalToken(authorization(request), options.ownerToken)) throw new HttpError(403, 'Use the original private pairing link to pair a new phone.');
      const name = safeText(body.name, 'Device name', 80);
      const e2eePublicKey = body.e2eePublicKey === undefined ? undefined : (isValidE2eePublicKey(body.e2eePublicKey) ? body.e2eePublicKey : (() => { throw new HttpError(400, 'Invalid device encryption key.'); })());
      let notification: PushSubscription | undefined;
      if (body.notificationSubscription !== undefined) {
        if (!body.notificationSubscription || typeof body.notificationSubscription !== 'object' || Array.isArray(body.notificationSubscription)) throw new HttpError(400, 'Invalid push subscription.');
        notification = pushSubscription(body.notificationSubscription as Record<string, unknown>);
      }
      const pairing = devicePairing.then(async () => {
        const previous = notification ? subscriptions.get(notification.endpoint) : undefined;
        if (notification && !matchingSubscription(previous, notification, undefined)) throw new HttpError(409, 'Refresh notification settings or turn notifications off before remembering this phone.');
        if (devices.list().length >= 10) throw new HttpError(429, 'Ten phones are already paired. Revoke a phone before pairing another.');
        const paired = await devices.pair(name, e2eePublicKey);
        if (!notification || !previous) return paired;
        let migrated: StoredSubscription | undefined;
        try {
          if (subscriptions.get(notification.endpoint) !== previous) throw new Error('Notification enrollment changed.');
          migrated = { ...notification, deviceId: paired.device.id };
          subscriptions.set(notification.endpoint, migrated);
          await persistSubscriptions();
          if (!devices.active(paired.device.id) || subscriptions.get(notification.endpoint) !== migrated) throw new Error('Phone enrollment changed.');
          return paired;
        } catch {
          devices.remove(paired.device.id);
          // Never overwrite an unrelated concurrent re-enrollment on rollback.
          if (migrated && subscriptions.get(notification.endpoint) === migrated) subscriptions.set(notification.endpoint, previous);
          await Promise.allSettled([devices.persist(), persistSubscriptions()]);
          throw new HttpError(500, 'The phone could not be paired. Refresh notification settings and try again.');
        }
      });
      devicePairing = pairing.then(() => {}, () => {});
      // The phone stores the notification key with its pairing straight away.
      json(response, 201, { ...await pairing, info }); return;
    }
    if (url.pathname === '/api/pairing' && request.method === 'POST') {
      // Only the owner key on the computer can invite a phone. A paired phone
      // and the agent cannot mint codes.
      if (!master) throw new HttpError(403, 'Create pairing codes on the computer running Keep Safe.');
      prunePairing();
      const open = [...pairingCodes].filter(([, item]) => !item.claimed);
      if (open.length >= 5) pairingCodes.delete(open[0][0]);
      let code = '';
      for (let index = 0; index < 8; index++) code += pairingAlphabet[randomInt(pairingAlphabet.length)];
      // A code is only useful once the phone has somewhere to send it.
      if (options.link && !await options.link.ready(45_000)) throw new HttpError(503, 'The secure link to this computer is not ready. Check the internet connection, then try again.');
      const expiresAt = now() + pairingCodeLifetimeMs;
      pairingCodes.set(code, { expiresAt });
      pairingFailures = 0;
      json(response, 201, { code, expiresAt: new Date(expiresAt).toISOString(), link: pairingLink(code) }); return;
    }
    const revoke = /^\/api\/devices\/([a-f0-9-]{36})\/revoke$/.exec(url.pathname);
    if (revoke && request.method === 'POST') {
      requireOwner();
      if (!devices.remove(revoke[1])) throw new HttpError(404, 'Paired phone not found.');
      disconnectDevice(revoke[1]);
      await devices.persist(); await persistSubscriptions();
      json(response, 200, { ok: true }); return;
    }
    if (url.pathname === '/api/profiles' && request.method === 'GET') {
      requireOwner();
      json(response, 200, { profiles: profiles.list() }); return;
    }
    const profileAction = /^\/api\/profiles\/([a-f0-9-]{36})\/(revoke|policy)$/.exec(url.pathname);
    if (profileAction && request.method === 'POST') {
      requireOwner();
      const [, profileId, kind] = profileAction;
      if (kind === 'policy') {
        const body = await jsonBody(request);
        requireOwner();
        if (typeof body.autoApprove !== 'boolean') throw new HttpError(400, 'Specify autoApprove as true or false.');
        try {
          const updated = await profiles.setAutoApprove(profileId, body.autoApprove);
          json(response, 200, { profile: updated }); return;
        } catch (error) {
          const msg = (error as Error).message;
          throw new HttpError(msg.includes('not found') ? 404 : 400, msg);
        }
      }
      // Close every browser signed in with this session before wiping it. One that
      // is still opening is closed as soon as it has, by whoever opened it: from
      // here on the session does not exist, and nobody is shown or handed it.
      await Promise.all([...entries.values()].filter(item => item.profileId === profileId).map(item => closeEntry(item)));
      const removed = await profiles.revoke(profileId);
      if (!removed) throw new HttpError(404, 'Saved site session not found.');
      for (const item of entries.values()) {
        if (item.request.savedSession?.profileId === profileId) delete item.request.savedSession;
      }
      broadcast();
      json(response, 200, { ok: true }); return;
    }
    // Counts only: lets an agent tell its user that no phone is paired yet.
    if (url.pathname === '/api/status' && request.method === 'GET') { json(response, 200, { phones: devices.list().length, notifications: subscriptions.size, browserAvailable: info.browserAvailable, busy: [...entries.values()].some(entry => !terminal.has(entry.request.status) || entry.browser || entry.opening), ...(managedBrowser ? { browser: managedBrowser } : {}), ...(desktopSignIn ? { signIn: desktopSignIn.server.kind } : {}), version: info.version, ...(options.link ? { link: options.link.state(), ...(options.link.url() ? { publicUrl: options.link.url() } : {}) } : {}) }); return; }
    if (url.pathname === '/api/info' && request.method === 'GET') { if (!owner) throw new HttpError(403, 'Owner access is required.'); json(response, 200, info); return; }
    if (url.pathname === '/api/history/clear' && request.method === 'POST') {
      requireOwner();
      const body = await jsonBody(request);
      requireOwner();
      if (body.confirm !== true) throw new HttpError(400, 'Confirm history cleanup with {"confirm":true}.');
      const result = clearHistory();
      if (result.removed) broadcast();
      json(response, 200, result); return;
    }
    if (url.pathname === '/api/requests' && request.method === 'GET') { if (!owner) throw new HttpError(403, 'Owner access is required.'); json(response, 200, { requests: list(), now: new Date(now()).toISOString() }); return; }
    if (url.pathname === '/api/requests' && request.method === 'POST') {
      if (!agent) throw new HttpError(403, 'Agent access is required.');
      if ([...entries.values()].filter(entry => !terminal.has(entry.request.status)).length >= 20) throw new HttpError(429, 'The request queue is full.');
      const body = await jsonBody(request);
      let target: string; let cdpUrl: string | undefined;
      try { target = validateTargetUrl(body.url, options.allowLocalUrls); cdpUrl = validateCdpUrl(body.cdpUrl); } catch (error) { throw new HttpError(400, (error as Error).message); }
      const ttl = body.ttlSeconds === undefined ? 600 : body.ttlSeconds;
      if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < 1 || ttl > 1800) throw new HttpError(400, 'ttlSeconds must be an integer between 1 and 1800.');
      const fields = fieldNames(body.fields);
      const time = now();
      const targetOrigin = new URL(target).origin;
      const savedProfile = !cdpUrl ? profiles.getByOrigin(targetOrigin) : undefined;
      const item: LoginRequest = {
        id: randomUUID(),
        agent: safeText(body.agent, 'Agent', 80),
        title: safeText(body.title, 'Title', 120),
        url: target,
        origin: targetOrigin,
        reason: safeText(body.reason, 'Reason', 500, 'Complete the sign-in so your agent can continue.', true),
        ...(fields ? { fields } : {}),
        ...(savedProfile ? { savedSession: { profileId: savedProfile.profile.id, expiresAt: savedProfile.profile.expiresAt } } : {}),
        status: 'pending',
        createdAt: new Date(time).toISOString(),
        updatedAt: new Date(time).toISOString(),
        expiresAt: new Date(time + ttl * 1000).toISOString(),
      };
      // Body reading is asynchronous, so recheck resource limits immediately
      // before mutation. Never evict an outcome the agent can still retrieve.
      if ([...entries.values()].filter(entry => !terminal.has(entry.request.status)).length >= 20) throw new HttpError(429, 'The request queue is full.');
      if (entries.size >= 100) {
        const oldestSafe = [...entries].find(([, entry]) => removable(entry));
        if (!oldestSafe) throw new HttpError(429, 'History is full of protected requests. Wait for their original deadlines before creating another.');
        entries.delete(oldestSafe[0]);
      }
      const createdEntry: Entry = { request: item, cdpUrl };
      entries.set(item.id, createdEntry);
      broadcast();
      if (!stopping && !cdpUrl && !savedProfile && warmPool && [...clients].some(c => c.authenticated)) {
        warmPool.prime(lastPhoneViewport);
      }
      const sendNotification = () => {
        const notification = notify(item).catch(() => {});
        notifications.add(notification);
        void notification.then(() => notifications.delete(notification));
      };
      if (savedProfile && savedProfile.profile.autoApprove && !savedProfile.profile.highRisk && !profileInUse(savedProfile.dir, createdEntry) && !stopping) {
        // Auto-approve low-risk saved session only if the website still recognizes the cookies.
        createdEntry.profileId = savedProfile.profile.id;
        createdEntry.profileDir = savedProfile.dir;
        const opening = (options.browserFactory ?? openBrowser)({
          url: item.url,
          allowLocalUrls: !!options.allowLocalUrls,
          profileDir: savedProfile.dir,
          unattended: true,
        });
        createdEntry.opening = opening;
        void opening.then(async browser => {
          createdEntry.browser = browser;
          createdEntry.opening = undefined;
          if (stopping || terminal.has(createdEntry.request.status) || now() >= Date.parse(createdEntry.request.expiresAt)) {
            await closeEntry(createdEntry);
            return;
          }
          // The owner approved it themselves while the browser opened. From then
          // on only they hand it back, and the browser stays theirs.
          const owners = () => createdEntry.request.status === 'approved' || createdEntry.request.status === 'active';
          // They wiped the session, or took back its auto-approve, meanwhile.
          const allowed = () => profiles.getById(savedProfile.profile.id)?.profile.autoApprove === true;
          if (owners()) return;
          const ask = async () => { await closeEntry(createdEntry); if (!stopping && createdEntry.request.status === 'pending') sendNotification(); };
          if (!allowed()) { await ask(); return; }
          const form = await browser.inspectForm?.().catch(() => undefined);
          if (owners()) return;
          if (!allowed() || !form || form.origin !== item.origin || ['credentials', 'otp', 'challenge'].includes(form.stage)) {
            // Session expired, 2FA, another site, or a page that could not be read:
            // only a page seen to be past sign-in on this site goes to the agent unattended.
            await closeEntry(createdEntry);
            sendNotification();
            return;
          }
          await browser.prepareHandoff?.();
          if (owners()) return;
          if (stopping || terminal.has(createdEntry.request.status) || now() >= Date.parse(createdEntry.request.expiresAt)) {
            await closeEntry(createdEntry);
            return;
          }
          if (!allowed()) { await ask(); return; }
          // Nothing is awaited between the checks above and the outcome, so an
          // approval or a decline comes before it or finds the request ended.
          createdEntry.request.status = 'completed';
          createdEntry.request.savedSession = { profileId: savedProfile.profile.id, expiresAt: savedProfile.profile.expiresAt, autoApproved: true };
          createdEntry.request.updatedAt = new Date(now()).toISOString();
          broadcast();
          await profiles.touch(savedProfile.profile.id).catch(() => {});
        }).catch(async () => {
          createdEntry.opening = undefined;
          if (!createdEntry.browser) createdEntry.profileDir = undefined;
          // Whoever approved it meanwhile sees the failure, or still has the browser.
          if (createdEntry.request.status === 'approved' || createdEntry.request.status === 'active') return;
          await closeEntry(createdEntry);
          if (!stopping && createdEntry.request.status === 'pending') sendNotification();
        });
      } else {
        sendNotification();
      }
      json(response, 201, item); return;
    }
    const match = /^\/api\/requests\/([a-f0-9-]{36})(?:\/(approve|deny|complete))?$/.exec(url.pathname);
    if (match) {
      const entry = checkEntry(match[1]);
      if (request.method === 'GET' && !match[2]) {
        const waitParam = url.searchParams.get('wait');
        const sinceParam = url.searchParams.get('since');
        if (waitParam !== null && (!/^[1-9]\d?$/.test(waitParam) || Number(waitParam) > longPollMaxSeconds)) throw new HttpError(400, `wait must be an integer between 1 and ${longPollMaxSeconds} seconds.`);
        if (sinceParam !== null && (waitParam === null || !sinceParam || sinceParam.length > 64)) throw new HttpError(400, 'since requires wait and must be the updatedAt value from an earlier response.');
        const since = sinceParam ?? entry.request.updatedAt;
        // Hold the response until this request changes, reaches an outcome, or
        // the wait ends. A full waiter set degrades to an immediate answer.
        if (waitParam !== null && !stopping && waiters.size < longPollMaxWaiters && !terminal.has(entry.request.status) && entry.request.updatedAt === since) {
          await waitForChange(match[1], entry, since, Number(waitParam) * 1000, response);
          if (response.destroyed || request.socket.destroyed) return;
          if (owner) requireOwner();
          if (entries.get(match[1]) !== entry) throw new HttpError(404, 'Request not found.');
        }
        const browser = agent && entry.request.status === 'completed' && entry.browser?.cdpUrl && now() < Date.parse(entry.request.expiresAt) ? { cdpUrl: entry.browser.cdpUrl, pageUrl: entry.browser.pageUrl ?? entry.request.url } : undefined;
        const declineNote = agent && entry.request.status === 'denied' ? entry.declineNote : undefined;
        json(response, 200, { ...entry.request, ...(browser ? { browser } : {}), ...(declineNote ? { declineNote } : {}) }); return;
      }
      if (request.method !== 'POST' || !match[2]) throw new HttpError(405, 'Method not allowed.');
      if (!owner) throw new HttpError(403, 'Owner access is required.');
      const action = match[2];
      const checkOpen = () => {
        if (entry.finalizing) throw new HttpError(409, 'This request is already being handed back.');
        if (terminal.has(entry.request.status)) throw new HttpError(409, 'This request has already ended.');
        if (action === 'approve' && entry.request.status !== 'pending') throw new HttpError(409, 'This request is already approved.');
        if (action === 'complete' && !['approved', 'active'].includes(entry.request.status)) throw new HttpError(409, 'Approve this request before completing it.');
      };
      checkOpen();
      let keepSignedIn: { ttlHours?: number; autoApprove?: boolean } | undefined;
      if (action === 'complete' && request.headers['content-type']?.startsWith('application/json')) {
        const body = await jsonBody(request);
        requireOwner();
        // A decline, or a handback from another phone, can have come while the body did.
        checkOpen();
        if (body.keepSignedIn !== undefined && body.keepSignedIn !== false) {
          if (!profiles.enabled) throw new HttpError(409, 'Persistent site profiles are not enabled on this bridge.');
          if (entry.cdpUrl) throw new HttpError(400, 'Persistent site profiles are only available for Keep Safe managed browsers.');
          if (typeof body.keepSignedIn !== 'object' || !body.keepSignedIn || Array.isArray(body.keepSignedIn)) {
            throw new HttpError(400, 'keepSignedIn must be an object with ttlHours (1-168) and optional autoApprove.');
          }
          const ks = body.keepSignedIn as Record<string, unknown>;
          const ttlHours = ks.ttlHours === undefined ? 24 : ks.ttlHours;
          if (typeof ttlHours !== 'number' || !Number.isFinite(ttlHours) || ttlHours < 1 || ttlHours > 168) {
            throw new HttpError(400, 'ttlHours must be between 1 and 168.');
          }
          if (ks.autoApprove !== undefined && typeof ks.autoApprove !== 'boolean') {
            throw new HttpError(400, 'autoApprove must be a boolean.');
          }
          keepSignedIn = { ttlHours: Math.round(ttlHours), ...(ks.autoApprove !== undefined ? { autoApprove: ks.autoApprove } : {}) };
        }
      }
      if (action === 'complete') {
        entry.finalizing = true;
        let prepared = false;
        const controller = entry.controller;
        const pending = [entry.draining, entry.inputBarrier, controller?.operations].filter((operation): operation is Promise<void> => !!operation);
        if (pending.length) {
          const drain = Promise.allSettled(pending).then(() => {});
          entry.draining = drain;
          void drain.then(() => { if (entry.draining === drain) { entry.draining = undefined; resumeController(entry); } });
        }
        try {
          if (entry.draining) {
            let timeout: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([entry.draining, new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new HttpError(504, 'Browser input is still finishing. Retry completion in a moment.')), options.inputDrainTimeoutMs ?? 10_000); })]);
            } finally { clearTimeout(timeout); }
          }
          if (entry.opening) entry.browser = await entry.opening;
          if (now() >= Date.parse(entry.request.expiresAt) || entry.request.status === 'expired') { await expire(); throw new HttpError(409, 'This request has expired.'); }
          if (wiped(entry)) await discardBrowser(entry);
          if (!entry.browser) throw new HttpError(409, 'Open the browser session before completing the handoff.');
          if (keepSignedIn) {
            // A second browser on a folder that one has open would damage what it keeps there.
            if (profileInUse(profiles.dirFor(entry.request.origin), entry)) throw new HttpError(409, 'The saved session for this site is open in another sign-in. Hand this one back without keeping it signed in, or finish the other one first.');
          }
          await entry.browser.prepareHandoff?.();
          if (keepSignedIn) {
            let record;
            try { record = await profiles.prepare(entry.request.origin, keepSignedIn); }
            catch (error) { throw new HttpError(400, (error as Error).message); }
            await entry.browser.saveProfile?.(record.dir, entry.request.origin, Date.parse(record.profile.expiresAt));
            entry.profileId = record.profile.id;
            entry.request.savedSession = { profileId: record.profile.id, expiresAt: record.profile.expiresAt };
          }
          requireOwner();
          if (now() >= Date.parse(entry.request.expiresAt)) { await expire(); throw new HttpError(409, 'This request has expired.'); }
          // Its saved session was wiped meanwhile, and the browser closed with it.
          if (!entry.browser || entry.closing) throw new HttpError(409, 'The browser was closed before it was handed back. Open the session again.');
          prepared = true;
        } catch (error) {
          if (now() >= Date.parse(entry.request.expiresAt) || entry.request.status === 'expired') { await expire(); throw new HttpError(409, 'This request has expired.'); }
          if (error instanceof HttpError) throw error;
          throw new HttpError(502, 'The browser could not finish preparing the handoff. Reopen the session and try again.');
        } finally { entry.finalizing = false; if (!prepared) resumeController(entry); }
      }
      if (action === 'deny') await decline(entry);
      else {
        entry.request.status = action === 'approve' ? 'approved' : 'completed';
        entry.request.updatedAt = new Date(now()).toISOString();
        if (entry.controller && action === 'complete') unwatch(entry.controller);
        broadcast();
      }
      json(response, 200, entry.request);
      if (action === 'complete' && !stopping && warmPool && [...clients].some(c => c.authenticated)) {
        const replenish = setTimeout(() => { if (!stopping) warmPool.prime(lastPhoneViewport); }, 40);
        replenish.unref();
      }
      return;
    }
    const pushAction = /^\/api\/push\/(subscribe|status|unsubscribe)$/.exec(url.pathname);
    if (pushAction && request.method === 'POST') {
      requireOwner();
      if (pushAction[1] === 'subscribe' && !options.vapid) throw new HttpError(409, 'Push is unavailable on this bridge.');
      const body = await jsonBody(request);
      requireOwner();
      const subscription = pushSubscription(body);
      const matching = matchingSubscription(subscriptions.get(subscription.endpoint), subscription, device?.id);
      if (pushAction[1] === 'status') { json(response, 200, { enabled: matching }); return; }
      if (pushAction[1] === 'unsubscribe') {
        if (matching) { subscriptions.delete(subscription.endpoint); await persistSubscriptions(); }
        json(response, 200, { ok: true }); return;
      }
      if (subscriptions.size >= 10 && !subscriptions.has(subscription.endpoint)) throw new HttpError(429, 'Too many notification devices.');
      subscriptions.set(subscription.endpoint, { ...subscription, ...(device ? { deviceId: device.id } : {}) });
      await persistSubscriptions();
      json(response, 200, { ok: true }); return;
    }
    throw new HttpError(404, 'Not found.');
  })().catch(error => { if (!response.headersSent) json(response, error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? error.message : 'The bridge could not complete this request.', ...(error instanceof HttpError ? error.extra : {}) }); else response.end(); }); };
  const server = createServer(handler);
  // Loopback first. Extra listeners are private-network addresses the owner
  // chose, such as this computer's Tailscale IP.
  const extraServers = [...new Set(options.listenHosts ?? [])].filter(host => !['127.0.0.1', 'localhost'].includes(host)).map(host => ({ host, server: createServer(handler) }));
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 32_768, perMessageDeflate: false });
  const upgrade = (request: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
    if (stopping) { socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n', () => socket.destroy()); return; }
    // Nothing above this listener catches an error, so one would end the bridge
    // for every phone and agent: not a target that is no address, such as "//",
    // and not a connection that breaks before the upgrade.
    socket.on('error', () => socket.destroy());
    const url = requestAddress(request);
    if (!url) { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n', () => socket.destroy()); return; }
    if (url.pathname !== '/ws' || url.search || (request.headers.origin && !allowedOrigin(request.headers.origin))) { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    const waiting = [...clients].filter(client => !client.authenticated);
    if (clients.size - waiting.length >= authenticatedSockets) { socket.destroy(); return; }
    // Sockets that never authenticate must not keep the owner out. The oldest
    // one waiting gives way: a phone authenticates as soon as it is connected.
    if (waiting.length >= pendingSockets) { clients.delete(waiting[0]); clearTimeout(waiting[0].timer); waiting[0].ws.terminate(); }
    sockets.handleUpgrade(request, socket, head, ws => sockets.emit('connection', ws, request));
  };
  server.on('upgrade', upgrade);
  for (const extra of extraServers) extra.server.on('upgrade', upgrade);
  sockets.on('connection', (ws, request: IncomingMessage) => {
    // Disable Nagle so small H.264 delta frames and frame-acks flush immediately.
    (ws as unknown as { _socket?: { setNoDelay?: (enable: boolean) => void } })._socket?.setNoDelay?.(true);
    const client: Client = { local: onThisComputer(request), proxied: throughProxy(request), idle: 0, tick: 0, ws, authenticated: false, alive: true, pendingFrame: false, operations: Promise.resolve(), sendQueue: Promise.resolve(), recvQueue: Promise.resolve(), recvPending: 0, count: 0, window: Date.now(), streamedAt: 0, lastInputAt: 0, moves: 0, keptMoves: new Set(), lastWasMove: false, seq: 0, acked: 0, ackWaiters: new Set(), seqSentAt: new Map(), bytesInFlight: 0, ackRttMs: 0, streamTier: 'high', desiredTier: 'high', slowAcks: 0, fastAcks: 0, tierChangedAt: 0 };
    clients.add(client);
    client.timer = setTimeout(() => ws.close(authTimeoutCode, 'Authentication timeout'), options.authTimeoutMs ?? 5000);
    ws.on('pong', () => { client.alive = true; });
    const dispatch = (message: Record<string, unknown> | undefined) => {
      // Taken at once, never queued behind a slow browser action: the stream
      // waits on it. It changes nothing but the pace of frames to this phone.
      if (message?.type === 'frame-ack') { if (client.authenticated && validClient(client)) acknowledge(client, message.seq); return; }
      if (message?.type === 'video-reset') { if (client.authenticated && validClient(client)) client.frames?.resetVideo?.(message.fallback === true); return; }
      // Like a plain decline, one with a note never waits behind a slow page.
      if (message?.type === 'decline' && client.authenticated) {
        void declineWithNote(client, message).catch(() => send(client, { type: 'error', message: 'The requested action was not accepted. Check that the session is still active.' }));
        return;
      }
      // Number pointer moves at receipt, so one that waited behind a slow page
      // can be dropped once a newer position has arrived. The last move before
      // any other message is kept: a release happens where the finger was.
      const moving = (message?.type === 'touch' || message?.type === 'mouse') && message.phase === 'move';
      if (!moving && client.lastWasMove) client.keptMoves.add(client.moves);
      client.lastWasMove = moving;
      const move = moving ? ++client.moves : undefined;
      client.operations = client.operations.then(() => handleMessage(client, message, move)).catch(error => send(client, { type: 'error', message: error instanceof OwnerNotice ? error.message : 'The requested action was not accepted. Check that the session is still active.' }));
    };
    ws.on('message', raw => {
      // Limit at receipt, before queuing slow browser operations, to bound queued input memory.
      if (Date.now() - client.window > 1000) { client.window = Date.now(); client.count = 0; }
      if (++client.count > messagesPerSecond) { ws.close(4029, 'Input rate exceeded'); return; }
      let message: Record<string, unknown> | undefined;
      try { const parsed: unknown = JSON.parse(Buffer.from(raw as Buffer).toString()); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) message = parsed as Record<string, unknown>; } catch { /* Reported in order, below. */ }
      if (client.authenticated && !client.e2ee && client.recvPending === 0) {
        dispatch(message);
        return;
      }
      if (client.authenticated && client.e2ee?.decryptJsonSync && client.recvPending === 0) {
        if (!message || message.type !== 'enc') {
          client.ws.close(4003, 'Encrypted channel required');
          return;
        }
        let decrypted: unknown;
        try {
          decrypted = client.e2ee.decryptJsonSync(message);
        } catch {
          client.ws.close(4003, 'Encrypted channel verification failed');
          return;
        }
        if (!decrypted || typeof decrypted !== 'object' || Array.isArray(decrypted)) {
          client.ws.close(4003, 'Encrypted channel verification failed');
          return;
        }
        dispatch(decrypted as Record<string, unknown>);
        return;
      }
      // Serialize auth/handshake and E2EE decryption so monotonic sequence numbers never race.
      client.recvPending++;
      client.recvQueue = client.recvQueue.then(async () => {
        if (stopping || client.ws.readyState !== WebSocket.OPEN) return;
        if (!client.authenticated) {
          await handleMessage(client, message);
          return;
        }
        if (client.e2ee) {
          if (!message || message.type !== 'enc') {
            client.ws.close(4003, 'Encrypted channel required');
            return;
          }
          let decrypted: unknown;
          try {
            decrypted = client.e2ee.decryptJsonSync ? client.e2ee.decryptJsonSync(message) : await client.e2ee.decryptJson(message);
          } catch {
            client.ws.close(4003, 'Encrypted channel verification failed');
            return;
          }
          if (!decrypted || typeof decrypted !== 'object' || Array.isArray(decrypted)) {
            client.ws.close(4003, 'Encrypted channel verification failed');
            return;
          }
          dispatch(decrypted as Record<string, unknown>);
          return;
        }
        dispatch(message);
      }).catch(() => {
        if (client.ws.readyState === WebSocket.OPEN) client.ws.close(4003, 'Encrypted channel verification failed');
      }).finally(() => {
        client.recvPending--;
      });
    });
    ws.on('close', () => { clearTimeout(client.timer); unwatch(client); clients.delete(client); for (const waiter of [...client.ackWaiters]) waiter(); });
    ws.on('error', () => { /* Socket closes without logging input or credentials. */ });
  });
  const expiryTimer = setInterval(() => { void expire().catch(() => {}); }, options.expiryIntervalMs ?? 1000);
  expiryTimer.unref();
  const heartbeat = setInterval(() => { for (const client of clients) { if (!client.alive) client.ws.terminate(); else { client.alive = false; client.ws.ping(); } } }, 30_000);
  heartbeat.unref();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 4318, '127.0.0.1', resolve); });
  const address = server.address() as { port: number };
  const url = `http://127.0.0.1:${address.port}`;
  localUrl = url;
  origins.add(url); origins.add(`http://localhost:${address.port}`);
  const listening: string[] = [];
  for (const extra of extraServers) {
    // A missing interface (Tailscale stopped) must not stop the local bridge.
    try {
      await new Promise<void>((resolve, reject) => { extra.server.once('error', reject); extra.server.listen(address.port, extra.host, resolve); });
      listening.push(extra.host);
    } catch { /* Reported through `listening` so the CLI can explain it. */ }
  }
  return {
    server, url, port: address.port, info, listening,
    async close() {
      // Browser cleanup can await a renderer. Reject reconnects before the first
      // await, so no new socket can outlive the set terminated below.
      stopping = true;
      for (const waiter of [...waiters]) waiter(true);
      clearInterval(expiryTimer);
      clearInterval(heartbeat);
      for (const client of clients) { clearTimeout(client.timer); unwatch(client); client.ws.terminate(); }
      await Promise.all([
        warmPool?.close(),
        ...[...entries.values()].map(async entry => { if (entry.opening) { try { entry.browser = await entry.opening; } catch { /* Failed startup. */ } } await closeEntry(entry); }),
      ]);
      await new Promise<void>(resolve => sockets.close(() => resolve()));
      await Promise.all([server, ...extraServers.filter(extra => listening.includes(extra.host)).map(extra => extra.server)].map(item => new Promise<void>(resolve => { item.close(() => resolve()); item.closeAllConnections(); })));
      await devices.close();
      await profiles.close();
      pushTransport.close();
      await Promise.allSettled(notifications);
      await subscriptionsWriter.flush();
    },
  };
}
