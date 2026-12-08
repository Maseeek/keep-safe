/**
 * Application-layer end-to-end encryption (E2EE) for Keep Safe WebSocket traffic (#18).
 *
 * Uses only standard Web Crypto API (`crypto.subtle`) so Node 20+ (bridge) and
 * mobile/desktop browsers share the exact same audited implementation:
 *  - P-256 ECDH static device/bridge key pinning + per-connection ephemeral ECDH (forward secrecy)
 *  - HKDF-SHA-256 deriving separate 256-bit AES-GCM keys per direction (`c2s`, `s2c`)
 *  - Deterministic 96-bit nonces `[4-byte direction][8-byte big-endian monotonic seq]`
 *  - AAD binding protocol version, direction, frame kind (`json` | `bin`), and sequence number
 *  - Strict monotonic sequence enforcement rejecting replay, reorder, and tampering
 */

export const E2EE_VERSION = 1 as const;
export const E2EE_BINARY_MAGIC = new Uint8Array([0x4b, 0x53, 0x45, 0x31]); // "KSE1"

export interface E2eeKeyPairData {
  /** Base64url-encoded 65-byte uncompressed P-256 public key point. */
  publicKey: string;
  /** Exported P-256 private JWK (stored only in private config/storage, never in URLs/QR/logs). */
  privateKey: JsonWebKey;
}

export interface E2eeClientHello {
  version: typeof E2EE_VERSION;
  publicKey: string;
  ephemeralPublicKey: string;
  nonce: string;
}

export interface E2eeServerHello {
  version: typeof E2EE_VERSION;
  ephemeralPublicKey: string;
  nonce: string;
}

export interface EncryptedEnvelope {
  type: 'enc';
  v: typeof E2EE_VERSION;
  seq: number;
  ct: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function subtle(): SubtleCrypto {
  const api = globalThis.crypto?.subtle;
  if (!api) throw new Error('Web Crypto API is unavailable.');
  return api;
}

function bytesToBinaryString(bytes: Uint8Array): string {
  const chunk = 0x8000;
  if (bytes.length <= chunk) return String.fromCharCode(...bytes);
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunk) {
    parts.push(String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length))));
  }
  return parts.join('');
}

export function toBase64Url(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
  }
  return btoa(bytesToBinaryString(bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(value: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(value, 'base64url');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  return btoa(bytesToBinaryString(bytes));
}

export function fromBase64(value: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(value, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function asBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) return bytes as Uint8Array<ArrayBuffer>;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function isValidE2eePublicKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{86,90}$/.test(value)) return false;
  try {
    const raw = fromBase64Url(value);
    return raw.length === 65 && raw[0] === 0x04;
  } catch {
    return false;
  }
}

export function isValidE2eePrivateJwk(value: unknown): value is JsonWebKey {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const jwk = value as JsonWebKey;
  return jwk.kty === 'EC' && jwk.crv === 'P-256' && typeof jwk.x === 'string' && typeof jwk.y === 'string' && typeof jwk.d === 'string';
}

export function isValidE2eeNonce(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{20,32}$/.test(value)) return false;
  try { return fromBase64Url(value).length === 16; } catch { return false; }
}

export function randomNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export async function generateE2eeKeyPair(): Promise<E2eeKeyPairData> {
  const pair = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const rawPub = new Uint8Array(await subtle().exportKey('raw', pair.publicKey));
  const privateKey = await subtle().exportKey('jwk', pair.privateKey);
  return { publicKey: toBase64Url(rawPub), privateKey };
}

/** A key pair for one handshake. Its private half is never read out, so it is not extractable. */
export async function generateEphemeralKeyPair(): Promise<{ publicKey: string; privateKey: CryptoKey }> {
  const pair = await subtle().generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const rawPub = new Uint8Array(await subtle().exportKey('raw', pair.publicKey));
  return { publicKey: toBase64Url(rawPub), privateKey: pair.privateKey };
}

const publicKeyCache = new Map<string, Promise<CryptoKey>>();
const privateJwkCache = new WeakMap<JsonWebKey, Promise<CryptoKey>>();

async function importPublicKey(encoded: string, cacheable = false): Promise<CryptoKey> {
  if (!isValidE2eePublicKey(encoded)) throw new Error('Invalid E2EE public key.');
  if (cacheable) {
    const hit = publicKeyCache.get(encoded);
    if (hit) return hit;
  }
  const raw = fromBase64Url(encoded);
  const promise = subtle().importKey('raw', asBufferSource(raw), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  if (cacheable) {
    if (publicKeyCache.size >= 64) {
      const oldest = publicKeyCache.keys().next().value;
      if (oldest !== undefined) publicKeyCache.delete(oldest);
    }
    publicKeyCache.set(encoded, promise);
    void promise.catch(() => { if (publicKeyCache.get(encoded) === promise) publicKeyCache.delete(encoded); });
  }
  return promise;
}

/** A private key is either stored as a JWK (the bridge's config) or held as a
 * non-extractable key the phone cannot hand out even to its own scripts. */
export type E2eePrivateKey = JsonWebKey | CryptoKey;

function isCryptoKey(value: unknown): value is CryptoKey {
  return typeof CryptoKey !== 'undefined' && value instanceof CryptoKey;
}

async function importPrivateKey(key: E2eePrivateKey): Promise<CryptoKey> {
  if (isCryptoKey(key)) {
    const algorithm = key.algorithm as EcKeyAlgorithm;
    if (key.type !== 'private' || algorithm.name !== 'ECDH' || algorithm.namedCurve !== 'P-256' || !key.usages.includes('deriveBits')) throw new Error('Invalid E2EE private key.');
    return key;
  }
  if (!isValidE2eePrivateJwk(key)) throw new Error('Invalid E2EE private key.');
  const cached = privateJwkCache.get(key);
  if (cached) return cached;
  const promise = subtle().importKey('jwk', key, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  privateJwkCache.set(key, promise);
  void promise.catch(() => { if (privateJwkCache.get(key) === promise) privateJwkCache.delete(key); });
  return promise;
}

/** The first 128 bits of SHA-256 over a bridge's raw public key. Pairing links
 * and QR codes carry it, so a phone can tell whether the key it is handed over
 * the network is the one shown on the computer's screen. */
export async function e2eeKeyFingerprint(publicKey: string): Promise<string> {
  if (!isValidE2eePublicKey(publicKey)) throw new Error('Invalid E2EE public key.');
  const digest = new Uint8Array(await subtle().digest('SHA-256', asBufferSource(fromBase64Url(publicKey))));
  return toBase64Url(digest.subarray(0, 16));
}

export function isValidE2eeFingerprint(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value);
}

/** What both ends of a pairing know: their static keys, the phone's new ID and
 * the one-time code. */
export interface PairingSealInput {
  localStaticPrivate: E2eePrivateKey;
  remoteStaticPublic: string;
  bridgePublicKey: string;
  devicePublicKey: string;
  deviceId: string;
  code: string;
}

export interface SealedSecret { iv: string; ct: string }

async function pairingKey(input: PairingSealInput): Promise<{ key: CryptoKey; aad: Uint8Array }> {
  const api = subtle();
  const [localPrivate, remotePublic] = await Promise.all([importPrivateKey(input.localStaticPrivate), importPublicKey(input.remoteStaticPublic)]);
  const bits = await api.deriveBits({ name: 'ECDH', public: remotePublic }, localPrivate, 256);
  const aad = encoder.encode(`keep-safe-pair-v1|${input.deviceId}|${input.bridgePublicKey}|${input.devicePublicKey}|${input.code}`);
  const salt = await api.digest('SHA-256', asBufferSource(aad));
  const base = await api.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  const key = await api.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: asBufferSource(encoder.encode('keep-safe-pair-token-v1')) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  return { key, aad };
}

/** Encrypts a new phone's key to that phone, so a tunnel that carries the
 * pairing answer never sees it. Only the holder of the phone's private key and
 * the bridge's private key can derive the AES key. */
export async function sealPairingSecret(input: PairingSealInput, secret: string): Promise<SealedSecret> {
  const { key, aad } = await pairingKey(input);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: asBufferSource(iv), additionalData: asBufferSource(aad) }, key, asBufferSource(encoder.encode(secret))));
  return { iv: toBase64Url(iv), ct: toBase64Url(ct) };
}

export async function openPairingSecret(input: PairingSealInput, sealed: unknown): Promise<string> {
  if (!sealed || typeof sealed !== 'object' || Array.isArray(sealed)) throw new Error('Invalid sealed secret.');
  const { iv, ct } = sealed as Record<string, unknown>;
  if (typeof iv !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(iv) || typeof ct !== 'string' || !/^[A-Za-z0-9_-]{22,400}$/.test(ct)) throw new Error('Invalid sealed secret.');
  const { key, aad } = await pairingKey(input);
  const plain = await subtle().decrypt({ name: 'AES-GCM', iv: asBufferSource(fromBase64Url(iv)), additionalData: asBufferSource(aad) }, key, asBufferSource(fromBase64Url(ct)));
  return decoder.decode(plain);
}

function buildIv(direction: 'c2s' | 's2c', seq: number): Uint8Array {
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('Invalid E2EE sequence number.');
  const iv = new Uint8Array(12);
  iv.set(direction === 'c2s' ? [0x43, 0x32, 0x53, 0x31] : [0x53, 0x32, 0x43, 0x31], 0);
  const view = new DataView(iv.buffer, iv.byteOffset, iv.byteLength);
  const high = Math.floor(seq / 0x100000000);
  const low = seq >>> 0;
  view.setUint32(4, high, false);
  view.setUint32(8, low, false);
  return iv;
}

function buildAad(direction: 'c2s' | 's2c', kind: 'json' | 'bin', seq: number): Uint8Array {
  return encoder.encode(`keep-safe-e2ee-v1|${direction}|${kind}|${seq}`);
}

/** Optional synchronous AES-256-GCM backend (e.g., Node.js native OpenSSL crypto)
 * producing bit-for-bit identical ciphertext + 16-byte auth tag as Web Crypto. */
export interface NativeAesGcmEngine {
  encrypt(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Uint8Array;
  decrypt(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, ciphertextWithTag: Uint8Array): Uint8Array;
  /** Optional single-allocation binary frame encryption: writes `prefix`, ciphertext of `parts`, and 16-byte tag into one buffer. */
  encryptPacket?(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, prefix: Uint8Array, parts: readonly Uint8Array[]): Uint8Array;
}

let nativeAesGcm: NativeAesGcmEngine | null = null;
export function registerNativeAesGcm(engine: NativeAesGcmEngine | null) {
  nativeAesGcm = engine;
}

export interface E2eeSession {
  encryptJson(payload: unknown): Promise<string>;
  decryptJson(envelope: unknown): Promise<unknown>;
  encryptBinary(payload: Uint8Array): Promise<Uint8Array>;
  decryptBinary(packet: Uint8Array): Promise<Uint8Array>;
  encryptJsonSync?(payload: unknown): string;
  decryptJsonSync?(envelope: unknown): unknown;
  encryptBinarySync?(payload: Uint8Array): Uint8Array;
  encryptBinaryPartsSync?(parts: readonly Uint8Array[]): Uint8Array;
  decryptBinarySync?(packet: Uint8Array): Uint8Array;
  readonly sendSeq: number;
  readonly recvSeq: number;
}

export interface DeriveSessionInput {
  role: 'client' | 'server';
  deviceId: string;
  localStaticPrivate: E2eePrivateKey;
  remoteStaticPublic: string;
  localEphemeralPrivate: CryptoKey;
  remoteEphemeralPublic: string;
  bridgePublicKey: string;
  devicePublicKey: string;
  clientNonce: string;
  serverNonce: string;
}

const c2sInfo = encoder.encode('keep-safe-e2ee-v1-c2s');
const s2cInfo = encoder.encode('keep-safe-e2ee-v1-s2c');

export async function deriveE2eeSession(input: DeriveSessionInput): Promise<E2eeSession> {
  const api = subtle();
  const [staticPriv, remoteStaticPub, remoteEphemPub] = await Promise.all([
    importPrivateKey(input.localStaticPrivate),
    importPublicKey(input.remoteStaticPublic, true),
    importPublicKey(input.remoteEphemeralPublic, false),
  ]);
  const [staticBits, ephemeralBits] = await Promise.all([
    api.deriveBits({ name: 'ECDH', public: remoteStaticPub }, staticPriv, 256),
    api.deriveBits({ name: 'ECDH', public: remoteEphemPub }, input.localEphemeralPrivate, 256),
  ]);
  const ikm = new Uint8Array(64);
  ikm.set(new Uint8Array(staticBits), 0);
  ikm.set(new Uint8Array(ephemeralBits), 32);

  const transcript = encoder.encode(
    `keep-safe-e2ee-v1|${input.deviceId}|${input.bridgePublicKey}|${input.devicePublicKey}|${input.clientNonce}|${input.serverNonce}`,
  );
  const salt = await api.digest('SHA-256', asBufferSource(transcript));

  const sendDir: 'c2s' | 's2c' = input.role === 'client' ? 'c2s' : 's2c';
  const recvDir: 'c2s' | 's2c' = input.role === 'client' ? 's2c' : 'c2s';

  let sendSeq = 0;
  let recvSeq = 0;

  const engine = nativeAesGcm;
  if (engine) {
    const baseKey = await api.importKey('raw', asBufferSource(ikm), 'HKDF', false, ['deriveBits']);
    const [c2sBits, s2cBits] = await Promise.all([
      api.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: asBufferSource(c2sInfo) }, baseKey, 256),
      api.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: asBufferSource(s2cInfo) }, baseKey, 256),
    ]);
    const sendKey = new Uint8Array(input.role === 'client' ? c2sBits : s2cBits);
    const recvKey = new Uint8Array(input.role === 'client' ? s2cBits : c2sBits);

    const encryptJsonSync = (payload: unknown): string => {
      const seq = ++sendSeq;
      const iv = buildIv(sendDir, seq);
      const aad = buildAad(sendDir, 'json', seq);
      const plaintext = encoder.encode(JSON.stringify(payload));
      const cipher = engine.encrypt(sendKey, iv, aad, plaintext);
      const envelope: EncryptedEnvelope = { type: 'enc', v: E2EE_VERSION, seq, ct: toBase64(cipher) };
      return JSON.stringify(envelope);
    };
    const decryptJsonSync = (raw: unknown): unknown => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid encrypted envelope.');
      const env = raw as Record<string, unknown>;
      if (env.type !== 'enc' || env.v !== E2EE_VERSION || typeof env.seq !== 'number' || !Number.isSafeInteger(env.seq) || env.seq <= recvSeq || typeof env.ct !== 'string' || !env.ct) {
        throw new Error('Rejected encrypted envelope (invalid or replayed).');
      }
      const seq = env.seq;
      const iv = buildIv(recvDir, seq);
      const aad = buildAad(recvDir, 'json', seq);
      const cipher = fromBase64(env.ct);
      const plain = engine.decrypt(recvKey, iv, aad, cipher);
      recvSeq = seq;
      return JSON.parse(decoder.decode(plain));
    };
    const buildBinaryPrefix = (seq: number): Uint8Array => {
      const prefix = new Uint8Array(12);
      prefix.set(E2EE_BINARY_MAGIC, 0);
      const view = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength);
      view.setUint32(4, Math.floor(seq / 0x100000000), false);
      view.setUint32(8, seq >>> 0, false);
      return prefix;
    };
    const encryptBinaryPartsSync = (parts: readonly Uint8Array[]): Uint8Array => {
      const seq = ++sendSeq;
      const iv = buildIv(sendDir, seq);
      const aad = buildAad(sendDir, 'bin', seq);
      const prefix = buildBinaryPrefix(seq);
      if (engine.encryptPacket) return engine.encryptPacket(sendKey, iv, aad, prefix, parts);
      let total = 0;
      for (const part of parts) total += part.byteLength;
      const joined = new Uint8Array(total);
      let offset = 0;
      for (const part of parts) { joined.set(part, offset); offset += part.byteLength; }
      const cipher = engine.encrypt(sendKey, iv, aad, joined);
      const packet = new Uint8Array(12 + cipher.length);
      packet.set(prefix, 0);
      packet.set(cipher, 12);
      return packet;
    };
    const encryptBinarySync = (payload: Uint8Array): Uint8Array => encryptBinaryPartsSync([payload]);
    const decryptBinarySync = (packet: Uint8Array): Uint8Array => {
      if (packet.length < 28) throw new Error('Encrypted binary frame too short.');
      for (let i = 0; i < 4; i++) {
        if (packet[i] !== E2EE_BINARY_MAGIC[i]) throw new Error('Invalid encrypted binary frame magic.');
      }
      const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
      const seq = view.getUint32(4, false) * 0x100000000 + view.getUint32(8, false);
      if (!Number.isSafeInteger(seq) || seq <= recvSeq) throw new Error('Rejected replayed binary frame.');
      const iv = buildIv(recvDir, seq);
      const aad = buildAad(recvDir, 'bin', seq);
      const plain = engine.decrypt(recvKey, iv, aad, packet.subarray(12));
      recvSeq = seq;
      return plain;
    };

    return {
      get sendSeq() { return sendSeq; },
      get recvSeq() { return recvSeq; },
      encryptJsonSync,
      decryptJsonSync,
      encryptBinarySync,
      encryptBinaryPartsSync,
      decryptBinarySync,
      async encryptJson(payload: unknown): Promise<string> { return encryptJsonSync(payload); },
      async decryptJson(raw: unknown): Promise<unknown> { return decryptJsonSync(raw); },
      async encryptBinary(payload: Uint8Array): Promise<Uint8Array> { return encryptBinarySync(payload); },
      async decryptBinary(packet: Uint8Array): Promise<Uint8Array> { return decryptBinarySync(packet); },
    };
  }

  const baseKey = await api.importKey('raw', asBufferSource(ikm), 'HKDF', false, ['deriveKey']);
  const [c2sKey, s2cKey] = await Promise.all([
    api.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: asBufferSource(c2sInfo) },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    ),
    api.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: asBufferSource(s2cInfo) },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    ),
  ]);
  const sendKey = input.role === 'client' ? c2sKey : s2cKey;
  const recvKey = input.role === 'client' ? s2cKey : c2sKey;

  return {
    get sendSeq() { return sendSeq; },
    get recvSeq() { return recvSeq; },
    async encryptJson(payload: unknown): Promise<string> {
      const seq = ++sendSeq;
      const iv = buildIv(sendDir, seq);
      const aad = buildAad(sendDir, 'json', seq);
      const plaintext = encoder.encode(JSON.stringify(payload));
      const cipher = await api.encrypt(
        { name: 'AES-GCM', iv: asBufferSource(iv), additionalData: asBufferSource(aad) },
        sendKey,
        asBufferSource(plaintext),
      );
      const envelope: EncryptedEnvelope = { type: 'enc', v: E2EE_VERSION, seq, ct: toBase64(new Uint8Array(cipher)) };
      return JSON.stringify(envelope);
    },
    async decryptJson(raw: unknown): Promise<unknown> {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid encrypted envelope.');
      const env = raw as Record<string, unknown>;
      if (env.type !== 'enc' || env.v !== E2EE_VERSION || typeof env.seq !== 'number' || !Number.isSafeInteger(env.seq) || env.seq <= recvSeq || typeof env.ct !== 'string' || !env.ct) {
        throw new Error('Rejected encrypted envelope (invalid or replayed).');
      }
      const seq = env.seq;
      const iv = buildIv(recvDir, seq);
      const aad = buildAad(recvDir, 'json', seq);
      const cipher = fromBase64(env.ct);
      const plain = await api.decrypt(
        { name: 'AES-GCM', iv: asBufferSource(iv), additionalData: asBufferSource(aad) },
        recvKey,
        asBufferSource(cipher),
      );
      recvSeq = seq;
      return JSON.parse(decoder.decode(plain));
    },
    async encryptBinary(payload: Uint8Array): Promise<Uint8Array> {
      const seq = ++sendSeq;
      const iv = buildIv(sendDir, seq);
      const aad = buildAad(sendDir, 'bin', seq);
      const cipher = new Uint8Array(await api.encrypt(
        { name: 'AES-GCM', iv: asBufferSource(iv), additionalData: asBufferSource(aad) },
        sendKey,
        asBufferSource(payload),
      ));
      const packet = new Uint8Array(12 + cipher.length);
      packet.set(E2EE_BINARY_MAGIC, 0);
      const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
      view.setUint32(4, Math.floor(seq / 0x100000000), false);
      view.setUint32(8, seq >>> 0, false);
      packet.set(cipher, 12);
      return packet;
    },
    async decryptBinary(packet: Uint8Array): Promise<Uint8Array> {
      if (packet.length < 28) throw new Error('Encrypted binary frame too short.');
      for (let i = 0; i < 4; i++) {
        if (packet[i] !== E2EE_BINARY_MAGIC[i]) throw new Error('Invalid encrypted binary frame magic.');
      }
      const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
      const seq = view.getUint32(4, false) * 0x100000000 + view.getUint32(8, false);
      if (!Number.isSafeInteger(seq) || seq <= recvSeq) throw new Error('Rejected replayed binary frame.');
      const iv = buildIv(recvDir, seq);
      const aad = buildAad(recvDir, 'bin', seq);
      const cipher = packet.subarray(12);
      const plain = await api.decrypt(
        { name: 'AES-GCM', iv: asBufferSource(iv), additionalData: asBufferSource(aad) },
        recvKey,
        asBufferSource(cipher),
      );
      recvSeq = seq;
      return new Uint8Array(plain);
    },
  };
}

export function isEncryptedBinaryFrame(bytes: Uint8Array): boolean {
  return bytes.length >= 28 &&
    bytes[0] === E2EE_BINARY_MAGIC[0] &&
    bytes[1] === E2EE_BINARY_MAGIC[1] &&
    bytes[2] === E2EE_BINARY_MAGIC[2] &&
    bytes[3] === E2EE_BINARY_MAGIC[3];
}
