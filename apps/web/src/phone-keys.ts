/**
 * This phone's private encryption key, kept as a non-extractable CryptoKey in
 * IndexedDB. The app can use the key, but no script can read it out, the
 * app's own included. Neither a copy of the browser's storage nor script
 * injected into the page gets a key it can take away.
 *
 * Taking it away would matter. With the phone's private key, someone who
 * carries the tunnel can complete the handshake as the computer, because both
 * sides derive the same static secret, and then read what the owner types.
 *
 * A browser without IndexedDB, or one that cannot store a CryptoKey there,
 * keeps the key as a JWK in localStorage, as every version before 0.15.2 did.
 */
import { fromBase64Url, generateE2eeKeyPair, toBase64Url, type E2eePrivateKey } from "../../../packages/shared/src/e2ee";

const databaseName = "keep-safe-keys";
const storeName = "phone";

/** A phone key as the pairing holds it. Without `privateKey`, the key is in IndexedDB under `publicKey`. */
export interface PhoneKey { publicKey: string; privateKey?: JsonWebKey }

let opening: Promise<IDBDatabase> | undefined;
function database(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore(storeName); };
    request.onsuccess = () => {
      const opened = request.result;
      // Another tab upgrading the database gets it; this tab opens it again next time.
      opened.onversionchange = () => { opened.close(); opening = undefined; };
      resolve(opened);
    };
    request.onerror = () => reject(request.error ?? new Error("Key storage is unavailable."));
    request.onblocked = () => reject(new Error("Key storage is busy."));
  }).catch(error => { opening = undefined; throw error; });
  return opening;
}

async function transact<T>(mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const opened = await database();
  return new Promise<T>((resolve, reject) => {
    const transaction = opened.transaction(storeName, mode);
    const request = act(transaction.objectStore(storeName));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = () => reject(transaction.error ?? request.error ?? new Error("Key storage failed."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Key storage failed."));
  });
}

function usableKey(value: unknown): value is CryptoKey {
  if (typeof CryptoKey === "undefined" || !(value instanceof CryptoKey)) return false;
  const algorithm = value.algorithm as EcKeyAlgorithm;
  return value.type === "private" && !value.extractable && algorithm.name === "ECDH" && algorithm.namedCurve === "P-256" && value.usages.includes("deriveBits");
}

/** Stores the key and reads it back, so a browser that keeps something else
 * there, or nothing, is caught before the JWK is given up. */
async function keep(publicKey: string, privateKey: CryptoKey): Promise<boolean> {
  try {
    await transact("readwrite", store => store.put(privateKey, publicKey));
    return usableKey(await transact("readonly", store => store.get(publicKey)));
  } catch { return false; }
}

/** A new key pair for pairing. The private half never exists outside IndexedDB
 * unless the browser cannot store it there. */
export async function createPhoneKey(): Promise<PhoneKey | undefined> {
  if (!globalThis.crypto?.subtle) return undefined;
  try {
    if (typeof indexedDB !== "undefined") {
      const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
      const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
      if (await keep(publicKey, pair.privateKey)) return { publicKey };
    }
  } catch { /* Fall back to a key kept in localStorage. */ }
  return generateE2eeKeyPair().catch(() => undefined);
}

/** The private key, ready for the handshake or to open a sealed answer. */
export async function phonePrivateKey(key: PhoneKey): Promise<E2eePrivateKey> {
  if (key.privateKey) return key.privateKey;
  const stored = await read(key.publicKey);
  if (!usableKey(stored)) throw new MissingPhoneKey();
  return stored;
}

/** IndexedDB answered, and the key is not there: only pairing again helps. */
export class MissingPhoneKey extends Error {
  constructor() { super("This phone’s keys are gone, for example after its site data was cleared. Pair it again from your computer."); }
}
/** IndexedDB did not answer. The key may well be there, so the pairing is kept. */
export class KeyStoreUnavailable extends Error {
  constructor() { super("This phone could not open its keys just now. Close other Keep Safe tabs, then try again."); }
}
/** Keys already read in this page, so signing a request does not wait on IndexedDB. */
const loaded = new Map<string, CryptoKey>();
async function read(name: string): Promise<unknown> {
  const known = loaded.get(name);
  if (known) return known;
  if (typeof indexedDB === "undefined") throw new MissingPhoneKey();
  let held: unknown;
  try { held = await transact("readonly", store => store.get(name)); } catch { throw new KeyStoreUnavailable(); }
  if (typeof CryptoKey !== "undefined" && held instanceof CryptoKey) loaded.set(name, held);
  return held;
}

/** Moves a JWK kept by an earlier version into IndexedDB. True once the key
 * there is the same key, so the JWK can be dropped from localStorage. */
export async function adoptPhoneKey(key: Required<PhoneKey>): Promise<boolean> {
  try {
    if (!globalThis.crypto?.subtle || typeof indexedDB === "undefined") return false;
    const { x, y } = key.privateKey;
    if (!x || !y) return false;
    // The JWK names its own public key. Only a JWK for this pairing's key is stored under its name.
    const named = new Uint8Array([4, ...fromBase64Url(x), ...fromBase64Url(y)]);
    const pinned = fromBase64Url(key.publicKey);
    if (named.length !== 65 || pinned.length !== 65 || named.some((byte, index) => byte !== pinned[index])) return false;
    const privateKey = await crypto.subtle.importKey("jwk", key.privateKey, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    return await keep(key.publicKey, privateKey);
  } catch { return false; }
}

/**
 * The key this phone signs its requests with: HMAC-SHA-256 under SHA-256 of
 * its device key, the digest the computer keeps. Once the computer takes only
 * signed requests from the phone, the device key itself is never needed
 * again, so it is replaced in localStorage by this non-extractable key. A copy
 * of the device key would let anyone who reaches the computer approve,
 * decline or hand back requests as this phone.
 */
const proofKeyName = (deviceId: string) => `proof:${deviceId}`;

function usableProofKey(value: unknown): value is CryptoKey {
  if (typeof CryptoKey === "undefined" || !(value instanceof CryptoKey)) return false;
  const algorithm = value.algorithm as HmacKeyAlgorithm;
  return value.type === "secret" && !value.extractable && algorithm.name === "HMAC" && algorithm.hash.name === "SHA-256" && value.usages.includes("sign");
}

/** Stores the signing key made from a device key. True once it is stored and
 * signs as the device key does, so the device key can be dropped. */
export async function adoptProofKey(deviceId: string, deviceToken: string): Promise<boolean> {
  try {
    if (!globalThis.crypto?.subtle || typeof indexedDB === "undefined") return false;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(deviceToken));
    const key = await crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    await transact("readwrite", store => store.put(key, proofKeyName(deviceId)));
    const held = await transact("readonly", store => store.get(proofKeyName(deviceId)));
    if (!usableProofKey(held)) return false;
    const probe = new TextEncoder().encode(`keep-safe-proof-key-check:${deviceId}`);
    const [kept, made] = await Promise.all([crypto.subtle.sign("HMAC", held, probe), crypto.subtle.sign("HMAC", key, probe)]);
    const a = new Uint8Array(kept); const b = new Uint8Array(made);
    return a.length === b.length && a.every((byte, index) => byte === b[index]);
  } catch { return false; }
}

/** The signing key for a phone whose device key is no longer stored. */
export async function proofKey(deviceId: string): Promise<CryptoKey> {
  const held = await read(proofKeyName(deviceId));
  if (!usableProofKey(held)) throw new MissingPhoneKey();
  return held;
}
