import { useCallback, useEffect, useRef, useState } from "react";
import { createScreen, probeH264Support, readBinaryMedia, supportsH264, supportsWebp, type Screen, type VideoChunk } from "./screen";
import { onPhoneClock } from "./clock";
import {
  deriveE2eeSession,
  e2eeKeyFingerprint,
  E2EE_VERSION,
  generateEphemeralKeyPair,
  isValidE2eeFingerprint,
  isValidE2eeNonce,
  isValidE2eePrivateJwk,
  isValidE2eePublicKey,
  openPairingSecret,
  randomNonce,
  toBase64Url,
  type E2eeSession,
} from "../../../packages/shared/src/e2ee";
import { formatRequestProof, requestProofMessage, socketProofMessage } from "../../../packages/shared/src/request-proof";
import { adoptPhoneKey, adoptProofKey, createPhoneKey, KeyStoreUnavailable, MissingPhoneKey, phonePrivateKey, proofKey } from "./phone-keys";
import type {
  BrowserTab,
  BridgeInfo,
  ClientMessage,
  DevicePairResult,
  EditableKind,
  FormState,
  FormSubmitValue,
  ViewportRequest,
  HistoryCleanupResult,
  LoginRequest,
  PairedDevice,
  PageControlsSnapshot,
  ServerMessage,
  SsoProvider,
} from "../../../packages/shared/src/protocol";

export interface ConnectionE2ee {
  publicKey: string;
  /** Only where the browser cannot keep the key in IndexedDB, or from a
   * version before 0.15.3 until it is moved there (see phone-keys.ts). */
  privateKey?: JsonWebKey;
  bridgePublicKey: string;
}

export interface Connection {
  url: string;
  token: string;
  device?: PairedDevice;
  /** The computer's notification key. Tells this phone which computer an
   * address update in a notification came from. */
  source?: string;
  /** Pinned P-256 ECDH keypair + bridge public key for WebSocket E2EE (#18). */
  e2ee?: ConnectionE2ee;
  /** The computer takes signed requests from this phone and no longer takes
   * its key as a bearer token, so the key is never sent again. */
  proofs?: true;
}
/** What the live view is showing. The image itself is in `Workspace.screen`. */
export interface BrowserFrame {
  requestId: string;
  width: number;
  height: number;
  url: string;
  frameEpoch?: string;
  navigationAvailable?: boolean;
  /** The browser takes raw touch and mouse input. */
  gestures?: boolean;
  /** The image shows Chrome's own address bar, the place to check the address. */
  addressInView?: boolean;
}
/** What the owner can add to approving, declining or handing back. */
export interface RequestActionOptions {
  keepSignedIn?: { ttlHours: number; autoApprove?: boolean };
  /** With a decline only: what the agent should do instead. */
  note?: string;
}
const declineUnconfirmed = "Your computer did not confirm. Check whether the request was declined before trying again.";
type NavigationDirection = "back" | "forward" | "reload";
interface NavigationAttempt {
  navigationId: string;
  requestId: string;
  source: Connection;
  socket: WebSocket;
  previousEpoch?: string;
  result?: { frameEpoch: string; ok: boolean; message?: string };
  timer?: ReturnType<typeof setTimeout>;
}
export type ConnectionStatus =
  | "demo"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

const storageKey = "keep-safe.connection.v1";
const deviceStorageKey = "keep-safe.device.v1";
const noticeKey = "keep-safe.notice.v1";

export class BridgeError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** What a pairing link or scanned QR code carries. Never the owner token.
 * `key` names the computer's encryption key, so the phone can check the key
 * the network hands it against the one on the computer's screen. */
export interface PairingInvite { url: string; code: string; key?: string }

/** Accepts a pairing link, or a bare code when the page itself came from the bridge. */
export function parseInvite(text: string, fallbackUrl?: string): PairingInvite | null {
  const value = text.trim();
  const clean = (code: string | null) => {
    const normal = (code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    return /^[A-Z0-9]{8}$/.test(normal) ? normal : null;
  };
  try {
    const link = new URL(value);
    const params = new URLSearchParams(link.hash.slice(1));
    const code = clean(params.get("pair"));
    const key = params.get("key");
    // A key that is there but malformed is a damaged link, not an older one.
    if (code && key !== null && !isValidE2eeFingerprint(key)) return null;
    if (code) return { url: validateBridgeUrl(params.get("bridge") || link.origin), code, ...(key !== null ? { key } : {}) };
  } catch { /* Not a link: try it as a code. */ }
  const code = clean(value);
  if (!code || !fallbackUrl) return null;
  try { return { url: validateBridgeUrl(fallbackUrl), code }; } catch { return null; }
}

/** A pairing link for an app served somewhere else, such as a computer's own
 * Tailscale address. The scanner opens it, as the phone camera would. */
export function foreignPairingLink(text: string): string | null {
  try {
    const link = new URL(text.trim());
    const params = new URLSearchParams(link.hash.slice(1));
    if (!["https:", "http:"].includes(link.protocol) || link.origin === window.location.origin || params.get("bridge")) return null;
    if (link.username || link.password || link.pathname !== "/" || !/^[A-Za-z0-9]{8}$/.test((params.get("pair") ?? "").replace(/[^A-Za-z0-9]/g, ""))) return null;
    return link.href;
  } catch { return null; }
}

const linkCache = "keep-safe-link-v1";
const linkRecord = "/__keep-safe/link";
const validSource = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{87}$/.test(value);
/** The newest address a notification from the paired computer carried. The
 * service worker stores it; only that computer can send to this phone. */
async function notifiedAddress(): Promise<{ sourceKey?: unknown; url?: unknown } | null> {
  try {
    if (!("caches" in window)) return null;
    const hit = await (await caches.open(linkCache)).match(linkRecord);
    return hit ? (await hit.json()) as { sourceKey?: unknown; url?: unknown } : null;
  } catch { return null; }
}
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("");
/** Keyed by this phone's key, which only this phone and the computer it paired with can do. */
async function keyed(connection: Connection, message: string): Promise<string> {
  const text = new TextEncoder();
  const key = connection.token === tokenInStore
    ? await proofKey(connection.device?.id ?? "")
    : await crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", text.encode(connection.token)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, text.encode(message)));
}
/** Shows the computer this phone already holds a key, without sending the key.
 * Good for one code at one address, so nobody else can use it. */
async function relinkProof(connection: Connection | null, code: string, address: string, e2eePublicKey?: string): Promise<{ id: string; address: string; proof: string; keyProof?: string } | undefined> {
  try {
    if (!connection?.device || !globalThis.crypto?.subtle) return undefined;
    return {
      id: connection.device.id, address, proof: await keyed(connection, `keep-safe-relink:${code}:${address}`),
      // A computer that has another encryption key for this phone pairs it afresh only if its key signed this one.
      ...(e2eePublicKey ? { keyProof: await keyed(connection, `keep-safe-relink-key:${code}:${address}:${e2eePublicKey}`) } : {}),
    };
  } catch { return undefined; }
}
/** Anyone can put an address in a link and answer "you are paired with me
 * already". This phone's key goes there only if the answer holds what the
 * computer it paired with, and no other, can put in it. */
async function relinkConfirmed(connection: Connection, code: string, address: string, body: { device?: { id?: unknown }; proof?: unknown; info?: { e2eePublicKey?: unknown } }): Promise<boolean> {
  try {
    return body.device?.id === connection.device?.id && typeof body.proof === "string" &&
      body.proof === await keyed(connection, `keep-safe-relinked:${code}:${address}:${String(body.info?.e2eePublicKey ?? "")}`);
  } catch { return false; }
}
/** A computer that paired this phone afresh, in place of its old pairing, signs
 * that with the old key: only the computer it paired with can. */
async function replacedConfirmed(connection: Connection, code: string, address: string, body: { proof?: unknown; info?: { e2eePublicKey?: unknown } }): Promise<boolean> {
  try {
    return typeof body.proof === "string" && body.proof === await keyed(connection, `keep-safe-replaced:${code}:${address}:${String(body.info?.e2eePublicKey ?? "")}`);
  } catch { return false; }
}

export function defaultDeviceName(): string {
  const agent = navigator.userAgent;
  if (/iPhone/.test(agent)) return "iPhone";
  if (/iPad/.test(agent)) return "iPad";
  if (/Android/.test(agent)) return /Mobile/.test(agent) ? "Android phone" : "Android tablet";
  if (/Mac/.test(agent)) return "Mac browser";
  if (/Windows/.test(agent)) return "Windows browser";
  return "Browser";
}

export function validateBridgeUrl(url: string): string {
  return validateConnection(url, "placeholder").url;
}

export function validateConnection(url: string, token: string): Connection {
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url.trim()) ? url.trim() : `https://${url.trim()}`);
  } catch {
    throw new Error(
      "Enter a complete bridge address, such as https://your-tunnel.example.",
    );
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    throw new Error(
      "Use the bridge address without a username, password, query, or fragment.",
    );
  if (parsed.pathname !== "/")
    throw new Error(
      "Use the bridge address without a path, such as https://your-tunnel.example.",
    );
  // A page the bridge serves itself may talk to that bridge over the same
  // connection it was loaded on, such as a Tailscale address.
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) || parsed.origin === window.location.origin;
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local))
    throw new Error(
      "Use an HTTPS bridge address. HTTP is only allowed on localhost.",
    );
  if (!token.trim())
    throw new Error("Enter the owner token printed by your bridge.");
  return { url: parsed.origin, token: token.trim() };
}

function clearPairingStorage() {
  try {
    sessionStorage.removeItem(storageKey);
  } catch {
    /* Storage may be unavailable. */
  }
  try {
    localStorage.removeItem(deviceStorageKey);
  } catch {
    /* Storage may be unavailable. */
  }
}

function storeNotice(message: string) {
  try {
    if (message) sessionStorage.setItem(noticeKey, message);
    else sessionStorage.removeItem(noticeKey);
  } catch {
    /* Storage may be unavailable. */
  }
}

function readStoredNotice(): string {
  try {
    return sessionStorage.getItem(noticeKey) || "";
  } catch {
    return "";
  }
}

function parseE2ee(value: unknown): ConnectionE2ee | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    !isValidE2eePublicKey(candidate.publicKey) ||
    (candidate.privateKey !== undefined && !isValidE2eePrivateJwk(candidate.privateKey)) ||
    !isValidE2eePublicKey(candidate.bridgePublicKey)
  ) return undefined;
  return {
    publicKey: candidate.publicKey,
    ...(candidate.privateKey ? { privateKey: candidate.privateKey as JsonWebKey } : {}),
    bridgePublicKey: candidate.bridgePublicKey,
  };
}

/** Stands in for the device key of a phone that signs its requests, once the
 * key it signs with is in IndexedDB (see phone-keys.ts). It is never sent:
 * such a phone sends no bearer token. */
const tokenInStore = "in-key-store";
/** Phone keys now held in IndexedDB. Their JWK is never written to storage again. */
const keysInStore = new Set<string>();
/** Devices whose signing key is in IndexedDB. Their device key is never written to storage again. */
const tokensInStore = new Set<string>();
const signingKeyStored = (connection: Connection) => connection.proofs === true && !!connection.device && tokensInStore.has(connection.device.id);
/** The pairing as it is written to storage: without the secrets IndexedDB holds. */
function persistable<T extends Connection>(connection: T): T {
  void moveSecretsToStore(connection);
  let stored: T = connection;
  if (stored.e2ee?.privateKey && keysInStore.has(stored.e2ee.publicKey)) {
    const { privateKey: _moved, ...e2ee } = stored.e2ee;
    stored = { ...stored, e2ee };
  }
  if (stored.token !== tokenInStore && signingKeyStored(stored)) stored = { ...stored, token: tokenInStore };
  return stored;
}
const moving = new Set<string>();
/** Moves the phone's private key and, once it signs its requests, its device
 * key into IndexedDB as keys that cannot be read out, then takes them out of
 * both storage areas. Earlier versions kept both in localStorage. */
async function moveSecretsToStore(connection: Connection): Promise<void> {
  const e2ee = connection.e2ee;
  const device = connection.device;
  const keyToMove = e2ee?.privateKey && !keysInStore.has(e2ee.publicKey) ? e2ee : undefined;
  const tokenToMove = connection.proofs === true && device && connection.token !== tokenInStore && !tokensInStore.has(device.id) ? connection.token : undefined;
  const job = `${keyToMove?.publicKey ?? ""}|${tokenToMove ? device!.id : ""}`;
  if ((!keyToMove && !tokenToMove) || moving.has(job)) return;
  moving.add(job);
  try {
    if (keyToMove && await adoptPhoneKey({ publicKey: keyToMove.publicKey, privateKey: keyToMove.privateKey! })) keysInStore.add(keyToMove.publicKey);
    if (tokenToMove && await adoptProofKey(device!.id, tokenToMove)) tokensInStore.add(device!.id);
    for (const area of [sessionStorage, localStorage]) {
      try {
        const key = area === sessionStorage ? storageKey : deviceStorageKey;
        const raw = area.getItem(key);
        if (!raw) continue;
        const saved = JSON.parse(raw) as { token?: unknown; proofs?: unknown; device?: { id?: unknown }; e2ee?: { publicKey?: unknown; privateKey?: unknown } };
        let changed = false;
        if (saved.e2ee && typeof saved.e2ee.publicKey === "string" && keysInStore.has(saved.e2ee.publicKey) && saved.e2ee.privateKey !== undefined) { delete saved.e2ee.privateKey; changed = true; }
        if (saved.proofs === true && typeof saved.device?.id === "string" && tokensInStore.has(saved.device.id) && saved.token !== tokenInStore) { saved.token = tokenInStore; changed = true; }
        if (changed) area.setItem(key, JSON.stringify(saved));
      } catch { /* Tried again at the next start. */ }
    }
  } finally { moving.delete(job); }
}

function parseDevice(value: unknown): PairedDevice | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.id !== "string" ||
    typeof candidate.name !== "string" ||
    typeof candidate.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(candidate.expiresAt))
  ) {
    return undefined;
  }
  return {
    id: candidate.id,
    name: candidate.name,
    createdAt:
      typeof candidate.createdAt === "string"
        ? candidate.createdAt
        : candidate.expiresAt,
    expiresAt: candidate.expiresAt,
    lastSeenAt:
      typeof candidate.lastSeenAt === "string"
        ? candidate.lastSeenAt
        : candidate.expiresAt,
    current: true,
  };
}

const stillPaired = "This phone is still paired with your computer.";
interface InitialState { connection: Connection | null; notice: string; invite?: PairingInvite | null; previous?: Connection | null; switchTo?: Connection }
function initialState(): InitialState {
  const params = new URLSearchParams(window.location.hash.slice(1));
  const url = params.get("bridge");
  const token = params.get("token");
  if (params.get("pair") !== null) {
    // A one-time code: take it out of the address bar, then let the app claim it.
    const invite = parseInvite(window.location.href);
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    // A phone that is already paired keeps that pairing to prove itself with.
    if (invite) return { connection: null, notice: "", invite, previous: storedState().connection };
    const { connection } = storedState();
    return { connection, notice: `That pairing link is not valid. ${connection ? stillPaired : "Create a fresh one on your computer."}`, invite: null };
  }
  if (url !== null || token !== null) {
    // Remove the secret before any network request or browser history entry can retain it.
    window.history.replaceState(
      null,
      "",
      window.location.pathname + window.location.search,
    );
    try {
      const connection = validateConnection(url || "", token || "");
      // A link can come from anyone. A paired phone asks before it leaves its computer for another.
      const previous = storedState().connection;
      if (previous?.device && previous.url !== connection.url) return { connection: null, notice: "", previous, switchTo: connection };
      try {
        sessionStorage.setItem(storageKey, JSON.stringify(persistable(connection)));
      } catch {
        /* Memory-only if storage is unavailable. */
      }
      storeNotice("");
      return { connection, notice: "" };
    } catch {
      return storedState();
    }
  }
  return storedState();
}

/** The pairing this browser already holds, from this tab or from the remembered phone. */
function storedState(): { connection: Connection | null; notice: string } {
  try {
    const saved = sessionStorage.getItem(storageKey);
    if (saved) {
      const value = JSON.parse(saved) as Connection & { device?: unknown };
      const device = parseDevice(value.device);
      if (!device || Date.parse(device.expiresAt) > Date.now()) {
        const e2ee = parseE2ee((value as { e2ee?: unknown }).e2ee);
        const connection: Connection = {
          ...validateConnection(value.url, value.token),
          ...(device ? { device } : {}),
          ...(validSource(value.source) ? { source: value.source } : {}),
          ...(e2ee ? { e2ee } : {}),
          ...(device && value.proofs === true ? { proofs: true as const } : {}),
        };
        // A stored-away device key works only for a phone that signs its requests.
        if (connection.token !== tokenInStore || connection.proofs) {
          void moveSecretsToStore(connection);
          return { connection, notice: readStoredNotice() };
        }
      }
      sessionStorage.removeItem(storageKey);
    }
  } catch {
    /* Fall through to remembered device storage. */
  }
  try {
    const raw = localStorage.getItem(deviceStorageKey);
    if (raw) {
      const value = JSON.parse(raw) as {
        url?: string;
        token?: string;
        device?: unknown;
        source?: unknown;
        proofs?: unknown;
      };
      const device = parseDevice(value.device);
      if (!device) {
        clearPairingStorage();
        return { connection: null, notice: readStoredNotice() };
      }
      if (Date.parse(device.expiresAt) <= Date.now()) {
        clearPairingStorage();
        const expiredNotice =
          "This phone\u2019s pairing expired. Pair again from your computer.";
        storeNotice(expiredNotice);
        return { connection: null, notice: expiredNotice };
      }
      const e2ee = parseE2ee((value as { e2ee?: unknown }).e2ee);
      const connection: Connection = {
        ...validateConnection(value.url || "", value.token || ""),
        device,
        ...(validSource(value.source) ? { source: value.source } : {}),
        ...(e2ee ? { e2ee } : {}),
        ...(value.proofs === true ? { proofs: true as const } : {}),
      };
      // A stored-away device key works only for a phone that signs its requests.
      if (connection.token === tokenInStore && !connection.proofs) {
        clearPairingStorage();
        return { connection: null, notice: readStoredNotice() };
      }
      try {
        sessionStorage.setItem(storageKey, JSON.stringify(persistable(connection)));
      } catch {
        /* Memory-only session mirror. */
      }
      return { connection, notice: readStoredNotice() };
    }
  } catch {
    clearPairingStorage();
  }
  return { connection: null, notice: readStoredNotice() };
}

/** What a phone keeps between its auth message and the computer's answer. */
interface PhoneHandshake { ephemPrivate: CryptoKey; staticPrivate: Awaited<ReturnType<typeof phonePrivateKey>>; clientNonce: string }

/** The message a paired phone opens its socket with, and what it needs to
 * finish the handshake. The static key comes from IndexedDB. A phone that
 * signs its requests proves its key bound to this handshake, and never sends
 * the key itself. */
async function socketAuth(connection: Connection, ephemeral: Promise<{ publicKey: string; privateKey: CryptoKey }>): Promise<{ message: string; handshake: PhoneHandshake }> {
  const [ephem, staticPrivate] = await Promise.all([ephemeral, phonePrivateKey(connection.e2ee!)]);
  const clientNonce = randomNonce();
  const hello = { version: E2EE_VERSION, publicKey: connection.e2ee!.publicKey, ephemeralPublicKey: ephem.publicKey, nonce: clientNonce };
  const proven = signsRequests(connection) && connection.device
    ? { device: connection.device.id, proof: await keyed(connection, socketProofMessage(connection.device.id, hello.publicKey, hello.ephemeralPublicKey, hello.nonce)) }
    : { token: connection.token };
  return { message: JSON.stringify({ type: "auth", ...proven, e2ee: hello }), handshake: { ephemPrivate: ephem.privateKey, staticPrivate, clientNonce } };
}

interface EarlyConnect {
  url: string;
  token: string;
  deviceId?: string;
  e2eePublicKey?: string;
  ws: WebSocket;
  useE2ee: boolean;
  ephemPromise: Promise<{ publicKey: string; privateKey: CryptoKey }> | null;
  pendingHandshake: PhoneHandshake | null;
  /** IndexedDB lost this phone's key while the early socket set up. */
  keyMissing: boolean;
  authStarted: boolean;
  buffered: MessageEvent[];
  closed: boolean;
  timer: ReturnType<typeof setTimeout>;
  sendAuth: () => void;
}

let earlyConnect: EarlyConnect | null = null;

/** Begins TCP/WebSocket upgrade + P-256 ephemeral keygen while React is still
 * mounting, overlapping handshake RTT with initial render on paired loads. */
function startEarlyConnect() {
  if (typeof window === "undefined" || typeof WebSocket !== "function" || document.visibilityState === "hidden") return;
  try {
    const params = new URLSearchParams(window.location.hash.slice(1));
    if (params.has("pair") || params.has("bridge") || params.has("token") || params.has("qr") || params.has("desk")) return;
    const { connection } = storedState();
    if (!connection) return;
    const ws = new WebSocket(connection.url.replace(/^http/, "ws") + "/ws");
    ws.binaryType = "arraybuffer";
    const useE2ee = Boolean(connection.device && connection.e2ee && globalThis.crypto?.subtle);
    const ephemPromise = useE2ee && connection.e2ee ? generateEphemeralKeyPair() : null;
    const entry: EarlyConnect = {
      url: connection.url,
      token: connection.token,
      deviceId: connection.device?.id,
      e2eePublicKey: connection.e2ee?.publicKey,
      ws,
      useE2ee,
      ephemPromise,
      pendingHandshake: null,
      keyMissing: false,
      authStarted: false,
      buffered: [],
      closed: false,
      timer: setTimeout(() => {
        if (earlyConnect === entry) {
          earlyConnect = null;
          entry.closed = true;
          try { ws.close(); } catch { /* Already closed. */ }
        }
      }, 5000),
      sendAuth() {
        if (entry.authStarted || entry.closed || ws.readyState !== WebSocket.OPEN) return;
        entry.authStarted = true;
        if (useE2ee && connection.e2ee && ephemPromise) {
          void socketAuth(connection, ephemPromise).then(({ message, handshake }) => {
            if (entry.closed || ws.readyState !== WebSocket.OPEN) return;
            entry.pendingHandshake = handshake;
            ws.send(message);
          }).catch(reason => {
            entry.keyMissing = reason instanceof MissingPhoneKey;
            // Keys that could not be read just now are tried again, like a lost connection.
            if (!entry.closed && ws.readyState === WebSocket.OPEN) ws.close(reason instanceof KeyStoreUnavailable ? 4000 : 4003, "Encrypted channel setup failed");
          });
          return;
        }
        ws.send(JSON.stringify({ type: "auth", token: connection.token }));
      },
    };
    ws.onopen = () => entry.sendAuth();
    ws.onmessage = (event) => { entry.buffered.push(event); };
    ws.onerror = () => { entry.closed = true; };
    ws.onclose = () => { entry.closed = true; clearTimeout(entry.timer); if (earlyConnect === entry) earlyConnect = null; };
    earlyConnect = entry;
  } catch { /* Fall back cleanly to normal connect in useWorkspace. */ }
}

startEarlyConnect();
if (typeof window !== "undefined") void probeH264Support();

export function demoRequests(): LoginRequest[] {
  const now = Date.now();
  return [
    {
      id: "demo-github",
      agent: "Claude Code",
      title: "Connect to GitHub",
      url: "https://github.com/login",
      origin: "https://github.com",
      reason:
        "I need to open a pull request for your dashboard updates. Sign in to GitHub so I can continue.",
      status: "pending",
      createdAt: new Date(now - 120000).toISOString(),
      expiresAt: new Date(now + 12 * 60000).toISOString(),
      updatedAt: new Date(now - 120000).toISOString(),
    },
    {
      id: "demo-vercel",
      agent: "Codex",
      title: "Deploy your latest work",
      url: "https://vercel.com/login",
      origin: "https://vercel.com",
      reason:
        "Your preview is ready to deploy. I need you to sign in to Vercel in this browser to publish it.",
      status: "pending",
      createdAt: new Date(now - 60000).toISOString(),
      expiresAt: new Date(now + 14 * 60000).toISOString(),
      updatedAt: new Date(now - 60000).toISOString(),
    },
    {
      id: "demo-linear",
      agent: "Antigravity",
      title: "Pick up the next issue",
      url: "https://linear.app/login",
      origin: "https://linear.app",
      reason:
        "Sign in to your Linear workspace so I can read the acceptance criteria for the next task.",
      status: "pending",
      createdAt: new Date(now - 20000).toISOString(),
      expiresAt: new Date(now + 15 * 60000).toISOString(),
      updatedAt: new Date(now - 20000).toISOString(),
    },
    {
      id: "demo-done",
      agent: "Codex",
      title: "Review project files",
      url: "https://github.com",
      origin: "https://github.com",
      reason: "Read the project documentation.",
      status: "completed",
      createdAt: new Date(now - 35 * 60000).toISOString(),
      expiresAt: new Date(now - 20 * 60000).toISOString(),
      updatedAt: new Date(now - 32 * 60000).toISOString(),
    },
  ];
}

/** How far the computer's clock is from this phone's, per pairing. Signed
 * requests carry the computer's time, so a phone whose clock is off still
 * signs within the computer's window. */
const bridgeClocks = new Map<string, number>();
const clockOf = (connection: Connection) => `${connection.url} ${connection.device?.id ?? ""}`;
/** Records the computer's time, as each request list and a refused proof give it. */
export function noteBridgeTime(connection: Connection, computerNow: unknown) {
  const reported = typeof computerNow === "string" ? Date.parse(computerNow) : NaN;
  if (Number.isFinite(reported)) bridgeClocks.set(clockOf(connection), reported - Date.now());
}
/** Puts a request the bridge answered with on this phone's clock, as its lists are. */
function requestOnPhoneClock(connection: Connection | null, request: LoginRequest): LoginRequest {
  const offset = connection ? bridgeClocks.get(clockOf(connection)) : undefined;
  return offset === undefined ? request : onPhoneClock([request], new Date(Date.now() + offset).toISOString())[0];
}
const signsRequests = (connection: Connection) => Boolean(connection.device && connection.proofs && globalThis.crypto?.subtle);
/** A proof that this phone holds its key, good for this one request. */
async function requestProof(connection: Connection, method: string, path: string, body: string): Promise<string> {
  const target = new URL(connection.url + path);
  const time = Math.round(Date.now() + (bridgeClocks.get(clockOf(connection)) ?? 0));
  const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const bodyHash = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)));
  const signature = await keyed(connection, requestProofMessage(method, target.pathname + target.search, time, nonce, bodyHash));
  return formatRequestProof({ deviceId: connection.device!.id, time, nonce, signature });
}

export async function callBridge<T>(
  connection: Connection,
  path: string,
  options?: RequestInit,
  retried = false,
): Promise<T> {
  const signed = signsRequests(connection);
  const method = (options?.method ?? "GET").toUpperCase();
  const authorization = signed
    ? await requestProof(connection, method, path, typeof options?.body === "string" ? options.body : "")
    : `Bearer ${connection.token}`;
  const response = await fetch(connection.url + path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: authorization,
      ...options?.headers,
    },
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as {
      error?: string;
      proof?: unknown;
      now?: unknown;
    };
    // The computer accepted the proof but not its time: sign again on its clock.
    if (signed && !retried && response.status === 401 && body.proof === "clock") {
      noteBridgeTime(connection, body.now);
      return callBridge<T>(connection, path, options, true);
    }
    const fallback =
      response.status === 401 || response.status === 403
        ? "The owner token was not accepted. Check your pairing details and reconnect."
        : `The bridge returned ${response.status}. Please try again.`;
    throw new BridgeError(body.error || fallback, response.status);
  }
  return response.json() as Promise<T>;
}

export function useWorkspace(onError: (message: string) => void) {
  const [initial] = useState(initialState);
  const [connection, setConnection] = useState<Connection | null>(
    initial.connection,
  );
  const currentConnection = useRef(connection);
  currentConnection.current = connection;
  const connectionAttempt = useRef(0);
  const previousPairing = useRef(initial.previous ?? null);
  const followAddress = useRef<(source: Connection, record?: { sourceKey?: unknown; url?: unknown } | null) => Promise<void>>(async () => {});
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const moved = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; sourceKey?: unknown; url?: unknown } | null;
      if (data?.type === "bridge-address" && currentConnection.current) void followAddress.current(currentConnection.current, data);
    };
    navigator.serviceWorker.addEventListener("message", moved);
    return () => navigator.serviceWorker.removeEventListener("message", moved);
  }, []);
  const [pairingNotice, setPairingNotice] = useState(initial.notice);
  const [requests, setRequests] = useState<LoginRequest[]>(() =>
    initial.connection ? [] : demoRequests(),
  );
  const currentRequests = useRef(requests);
  currentRequests.current = requests;
  const [info, setInfo] = useState<BridgeInfo | null>(null);
  const currentInfo = useRef(info);
  currentInfo.current = info;
  const [status, setStatus] = useState<ConnectionStatus>(
    initial.connection ? "connecting" : "demo",
  );
  const [frame, setFrameState] = useState<BrowserFrame | null>(null);
  const h264Errors = useRef({ count: 0, at: 0, disabled: false });
  const onVideoErrorRef = useRef<() => void>(() => {});
  const screen = useRef<Screen | null>(null);
  screen.current ??= createScreen({ onVideoError: () => onVideoErrorRef.current() });
  /** Shows a new image, or removes the view and its image together. */
  const [tabs, setTabs] = useState<BrowserTab[]>([]);
  /** A copy the owner asked for and the bridge has not answered yet. */
  const copyAttempt = useRef<{ id: string; resolve: (text: string | null) => void; timer: ReturnType<typeof setTimeout> } | null>(null);
  const fillAttempt = useRef<{ id: string; resolve: (result: { ok: boolean; message?: string }) => void; timer: ReturnType<typeof setTimeout> } | null>(null);
  const endFill = useCallback((result: { ok: boolean; message?: string }) => {
    const pending = fillAttempt.current;
    if (!pending) return;
    fillAttempt.current = null;
    clearTimeout(pending.timer);
    pending.resolve(result);
  }, []);
  /** A decline with a note the bridge has not confirmed yet. */
  const declineAttempt = useRef<{ id: string; resolve: (result: { ok: boolean; message?: string }) => void; timer: ReturnType<typeof setTimeout> } | null>(null);
  const endDecline = useCallback((result: { ok: boolean; message?: string }) => {
    const pending = declineAttempt.current;
    if (!pending) return;
    declineAttempt.current = null;
    clearTimeout(pending.timer);
    pending.resolve(result);
  }, []);
  const endCopy = useCallback((text: string | null) => {
    const pending = copyAttempt.current;
    if (!pending) return;
    copyAttempt.current = null;
    clearTimeout(pending.timer);
    pending.resolve(text);
  }, []);
  /** Guided form state reported by the bridge for the active browser page. */
  const [formState, setFormState] = useState<{ requestId: string; state: FormState } | null>(null);
  const [formBusy, setFormBusy] = useState(false);
  const formAttempt = useRef<{ id: string; resolve: (result: { ok: boolean; message?: string; state?: FormState }) => void; timer: ReturnType<typeof setTimeout> } | null>(null);
  const endForm = useCallback((result: { ok: boolean; message?: string; state?: FormState }) => {
    const pending = formAttempt.current;
    if (!pending) return;
    formAttempt.current = null;
    clearTimeout(pending.timer);
    setFormBusy(false);
    pending.resolve(result);
  }, []);
  const setFrame = useCallback((next: BrowserFrame | null, media?: string | Blob | VideoChunk, onShown?: () => void) => {
    if (!next || media === undefined) { onShown?.(); screen.current!.clear(); setFrameState(null); setTabs([]); endCopy(null); endFill({ ok: false, message: "Browser view closed before filling finished." }); endForm({ ok: false, message: "Browser view closed before sign-in finished." }); setFormState(null); return; }
    if (typeof media !== "string" && !(media instanceof Blob)) screen.current!.showVideo(media, onShown);
    else screen.current!.show(media, onShown);
    // Most frames change only the picture, which React does not need to see.
    setFrameState(previous => previous && previous.requestId === next.requestId && previous.width === next.width && previous.height === next.height &&
      previous.url === next.url && previous.frameEpoch === next.frameEpoch && previous.navigationAvailable === next.navigationAvailable && previous.gestures === next.gestures && previous.addressInView === next.addressInView ? previous : next);
  }, [endCopy]);
  const [pendingInvite, setPendingInvite] = useState<PairingInvite | null>(initial.invite ?? null);
  const [pairingBusy, setPairingBusy] = useState(false);
  const inviteClaim = useRef<Promise<boolean> | null>(null);
  const [pairingError, setPairingError] = useState("");
  /** A link that would move this paired phone to another computer, until its owner says so. */
  const [pairingSwitch, setPairingSwitch] = useState<{ next: Connection; from: string; to: string } | null>(() =>
    initial.switchTo && initial.previous ? { next: initial.switchTo, from: new URL(initial.previous.url).host, to: new URL(initial.switchTo.url).host } : null);
  /** What the last tap left focused in the remote page, so the phone keyboard can follow. */
  const [typingTarget, setTypingTarget] = useState<{ requestId: string; editable: boolean; kind?: EditableKind; at: number } | null>(null);
  const viewport = useRef<ViewportRequest | null>(null);
  const [deviceEpoch, setDeviceEpoch] = useState(0);
  const [navigationBusy, setNavigationBusy] = useState(false);
  const [navigationError, setNavigationError] = useState("");
  const [navigationAvailable, setNavigationAvailable] = useState(false);
  const [navigationUncertain, setNavigationUncertain] = useState(false);
  const uncertainNavigation = useRef<{ source: Connection; requestId: string; resumed: boolean } | null>(null);
  const navigationAttempt = useRef<NavigationAttempt | null>(null);
  const expectedFrameEpoch = useRef<string | null>(null);
  const [pageControls, setPageControls] = useState<{ requestId: string; snapshot: PageControlsSnapshot } | null>(null);
  const [focusedControl, setFocusedControl] = useState<{ requestId: string; snapshotId: string; controlId: string } | null>(null);
  const [controlsBusy, setControlsBusy] = useState(false);
  const [focusBusy, setFocusBusy] = useState(false);
  const [focusBlocked, setFocusBlockedState] = useState(false);
  const focusBlockedRef = useRef(false);
  const setFocusBlocked = useCallback((blocked: boolean) => {
    focusBlockedRef.current = blocked;
    setFocusBlockedState(blocked);
  }, []);
  const [controlsError, setControlsError] = useState("");
  const [error, setError] = useState("");
  const socket = useRef<WebSocket | null>(null);
  const socketSource = useRef<Connection | null>(null);
  const socketChannel = useRef<{ ws: WebSocket; session: E2eeSession | null; required: boolean; sendQueue: Promise<void> } | null>(null);
  const [e2eeActive, setE2eeActive] = useState(false);
  const sendWire = useCallback((ws: WebSocket, payload: ClientMessage) => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    const channel = socketChannel.current?.ws === ws ? socketChannel.current : null;
    if (channel?.session) {
      const session = channel.session;
      channel.sendQueue = channel.sendQueue.then(async () => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const encrypted = await session.encryptJson(payload);
        if (ws.readyState === WebSocket.OPEN) ws.send(encrypted);
      }).catch(() => {
        if (ws.readyState === WebSocket.OPEN) ws.close(4003, "Encrypted channel error");
      });
      return true;
    }
    if (channel?.required) return false;
    ws.send(JSON.stringify(payload));
    return true;
  }, []);
  onVideoErrorRef.current = () => {
    const ws = socket.current;
    const nowMs = Date.now();
    if (nowMs - h264Errors.current.at > 5000) h264Errors.current.count = 0;
    h264Errors.current.at = nowMs;
    h264Errors.current.count += 1;
    const fallback = h264Errors.current.count >= 3;
    if (fallback) h264Errors.current.disabled = true;
    if (ws && ws.readyState === WebSocket.OPEN && transportWatchId.current) {
      sendWire(ws, { type: "video-reset", ...(fallback ? { fallback: true } : {}) });
    }
  };
  const [transportEpoch, setTransportEpoch] = useState(0);
  const transportSource = useRef<Connection | null>(null);
  const watchId = useRef<string | null>(null);
  const transportWatchId = useRef<string | null>(null);
  const freshFrame = useRef<{ socket: WebSocket; requestId: string; navigationAvailable?: boolean; frameEpoch?: string } | null>(null);
  const [browserVisible, setBrowserVisible] = useState(() => document.visibilityState !== "hidden");
  const pageVisible = useRef(browserVisible);
  const [browserPaused, setBrowserPaused] = useState(() => !browserVisible);
  const paused = useRef(browserPaused);
  const inspectionAttempt = useRef<string | null>(null);
  const focusAttempt = useRef<{ snapshotId: string; controlId: string } | null>(null);
  const clearControls = useCallback((resetFocus = true) => {
    const blocked = !resetFocus && (focusBlockedRef.current || focusAttempt.current !== null);
    inspectionAttempt.current = null; focusAttempt.current = null;
    setPageControls(null); setFocusedControl(null); setControlsBusy(false); setFocusBusy(false); setFocusBlocked(blocked); setControlsError("");
  }, [setFocusBlocked]);
  const errorCallback = useRef(onError);
  errorCallback.current = onError;
  const activeRequest = useCallback((requestId: string, list = currentRequests.current) =>
    list.some(request => request.id === requestId && ["approved", "active"].includes(request.status) &&
      Date.parse(request.expiresAt) > Date.now()), []);
  const visible = useCallback(() => pageVisible.current && document.visibilityState !== "hidden", []);
  const abandonNavigation = useCallback((message = "", resetUncertain = false) => {
    const previous = navigationAttempt.current;
    if (previous && message) {
      uncertainNavigation.current = { source: previous.source, requestId: previous.requestId, resumed: false };
      setNavigationUncertain(true);
    }
    if (resetUncertain) { uncertainNavigation.current = null; setNavigationUncertain(false); }
    if (previous?.timer) clearTimeout(previous.timer);
    navigationAttempt.current = null;
    expectedFrameEpoch.current = null;
    setNavigationBusy(false);
    setNavigationError(message);
  }, []);
  useEffect(() => () => {
    if (navigationAttempt.current?.timer) clearTimeout(navigationAttempt.current.timer);
    navigationAttempt.current = null;
  }, []);
  const retireTransport = useCallback(() => {
    const previous = socket.current;
    // Invalidate callbacks synchronously, before React effect cleanup or close.
    socket.current = null;
    socketSource.current = null;
    transportWatchId.current = null;
    freshFrame.current = null;
    if (navigationAttempt.current)
      abandonNavigation("Navigation was not confirmed. Check the website before trying again.");
    if (previous?.readyState === WebSocket.OPEN) sendWire(previous, { type: "unwatch" });
    socketChannel.current = null;
    setE2eeActive(false);
    previous?.close();
    if (currentConnection.current) {
      setStatus("connecting");
      setTransportEpoch(epoch => epoch + 1);
    }
  }, [abandonNavigation]);
  const pauseBrowser = useCallback(() => {
    const alreadyPaused = paused.current;
    paused.current = true;
    setBrowserPaused(true);
    setFrame(null);
    clearControls(false);
    freshFrame.current = null;
    transportWatchId.current = null;
    if (!alreadyPaused) retireTransport();
  }, [clearControls, retireTransport]);
  useEffect(() => {
    const hide = () => {
      pageVisible.current = false;
      setBrowserVisible(false);
      pauseBrowser();
    };
    const show = () => {
      pageVisible.current = document.visibilityState !== "hidden";
      setBrowserVisible(pageVisible.current);
      if (!pageVisible.current) pauseBrowser();
      // Becoming visible never grants browser control. Resume is explicit.
    };
    const visibility = () => document.visibilityState === "hidden" ? hide() : show();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    visibility();
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
    };
  }, [pauseBrowser]);

  const invalidatePairing = useCallback(
    (activeConnection: Connection | null, message: string) => {
      if (currentConnection.current !== activeConnection) return;
      connectionAttempt.current++;
      clearPairingStorage();
      storeNotice(message);
      setPairingNotice(message);
      watchId.current = null;
      setConnection(null);
      setInfo(null);
      setFrame(null);
      abandonNavigation("", true);
      setNavigationAvailable(false);
      clearControls();
      setRequests(demoRequests());
      setStatus("demo");
      setError("");
    },
    [clearControls, abandonNavigation],
  );

  const api = useCallback(
    async <T>(path: string, options?: RequestInit): Promise<T> => {
      if (!connection) throw new Error("Connect your computer first.");
      try {
        return await callBridge<T>(connection, path, options);
      } catch (reason) {
        if (reason instanceof MissingPhoneKey) {
          invalidatePairing(connection, reason.message);
          throw reason;
        }
        if (
          reason instanceof BridgeError &&
          reason.status === 404 &&
          path === "/api/devices"
        )
          throw new Error(
            "This bridge does not support remembered phones yet. Update Keep Safe on your computer. Tab-only pairing still works.",
          );
        if (
          reason instanceof BridgeError &&
          [401, 403].includes(reason.status) &&
          ["/api/info", "/api/requests", "/api/devices"].includes(path)
        ) {
          const message = connection.device
            ? "This phone\u2019s pairing expired or was revoked. Open a fresh pairing link from your computer."
            : "Your pairing was not accepted. Open a fresh pairing link from your computer.";
          invalidatePairing(connection, message);
          throw new Error(message);
        }
        throw reason;
      }
    },
    [connection, invalidatePairing],
  );

  useEffect(() => {
    if (!connection?.device) return;
    const remaining = Date.parse(connection.device.expiresAt) - Date.now();
    const timer = setTimeout(
      () =>
        invalidatePairing(
          connection,
          "This phone\u2019s pairing expired. Pair again from your computer.",
        ),
      // Timers cap near 24.8 days; a longer wait is re-armed by the refresh below.
      Math.min(Math.max(0, remaining), 2_000_000_000),
    );
    return () => clearTimeout(timer);
  }, [connection, invalidatePairing, deviceEpoch]);
  // The bridge extends an active phone's pairing. Mirror the new date locally so
  // this phone does not forget itself early. The connection object keeps its
  // identity: every in-flight guard compares against it.
  useEffect(() => {
    if (!connection?.device || status !== "connected") return;
    let cancelled = false;
    const refresh = () => {
      void callBridge<{ devices: PairedDevice[] }>(connection, "/api/devices").then(result => {
        const current = result.devices?.find(device => device.id === connection.device?.id);
        if (cancelled || currentConnection.current !== connection || !connection.device || !current || !Number.isFinite(Date.parse(current.expiresAt)) || current.expiresAt === connection.device.expiresAt) return;
        connection.device.expiresAt = current.expiresAt;
        try {
          if (localStorage.getItem(deviceStorageKey)) localStorage.setItem(deviceStorageKey, JSON.stringify({ version: 1, ...persistable(connection) }));
          sessionStorage.setItem(storageKey, JSON.stringify(persistable(connection)));
        } catch { /* The in-memory date still applies. */ }
        setDeviceEpoch(epoch => epoch + 1);
      }).catch(() => { /* The existing date stays in force. */ });
    };
    const initialTimer = setTimeout(refresh, 1500);
    const timer = setInterval(refresh, 6 * 60 * 60 * 1000);
    return () => { cancelled = true; clearTimeout(initialTimer); clearInterval(timer); };
  }, [connection, status]);

  useEffect(() => {
    if (!connection) { transportSource.current = null; return; }
    const sourceChanged = transportSource.current !== connection;
    transportSource.current = connection;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let wsReadyReceived = false;
    let current: WebSocket | undefined;
    let attempts = 0;
    const open = () => {
      if (stopped || currentConnection.current !== connection) return;
      transportWatchId.current = null;
      freshFrame.current = null;
      expectedFrameEpoch.current = null;
      setStatus(attempts ? "reconnecting" : "connecting");
      let claimed: EarlyConnect | null = null;
      if (
        attempts === 0 &&
        earlyConnect &&
        !earlyConnect.closed &&
        earlyConnect.url === connection.url &&
        earlyConnect.token === connection.token &&
        earlyConnect.deviceId === connection.device?.id &&
        earlyConnect.e2eePublicKey === connection.e2ee?.publicKey &&
        (earlyConnect.ws.readyState === WebSocket.CONNECTING || earlyConnect.ws.readyState === WebSocket.OPEN)
      ) {
        claimed = earlyConnect;
        earlyConnect = null;
        clearTimeout(claimed.timer);
      }
      current = claimed ? claimed.ws : new WebSocket(connection.url.replace(/^http/, "ws") + "/ws");
      current.binaryType = "arraybuffer";
      socket.current = current;
      socketSource.current = connection;
      const ws = current;
      const useE2ee = Boolean(connection.device && connection.e2ee && globalThis.crypto?.subtle);
      // Generate the per-connection P-256 ephemeral keypair in parallel with WebSocket upgrade.
      const ephemPromise = claimed ? claimed.ephemPromise : (useE2ee && connection.e2ee ? generateEphemeralKeyPair() : null);
      const channelState = { ws, session: null as E2eeSession | null, required: useE2ee, sendQueue: Promise.resolve() };
      socketChannel.current = channelState;
      let pendingHandshake: PhoneHandshake | null = claimed?.pendingHandshake ?? null;
      /** IndexedDB lost this phone's key, so only pairing again helps. */
      let keyMissing = false;
      let recvQueue = Promise.resolve();
      const currentSocket = () => !stopped && socket.current === ws && currentConnection.current === connection;
      const receivingBrowser = () => currentSocket() && !paused.current && visible() &&
        !!watchId.current && watchId.current === transportWatchId.current && activeRequest(watchId.current);
      const sendAuth = () => {
        if (!currentSocket() || ws.readyState !== WebSocket.OPEN) return;
        if (claimed) {
          claimed.sendAuth();
          return;
        }
        if (useE2ee && connection.e2ee && ephemPromise) {
          void socketAuth(connection, ephemPromise).then(({ message, handshake }) => {
            if (!currentSocket() || ws.readyState !== WebSocket.OPEN) return;
            pendingHandshake = handshake;
            ws.send(message);
          }).catch(reason => {
            keyMissing = reason instanceof MissingPhoneKey;
            // Keys that could not be read just now are tried again, like a lost connection.
            if (currentSocket()) ws.close(reason instanceof KeyStoreUnavailable ? 4000 : 4003, "Encrypted channel setup failed");
          });
          return;
        }
        ws.send(JSON.stringify({ type: "auth", token: connection.token }));
      };
      ws.onopen = sendAuth;
      const handleDecoded = (message: ServerMessage, media: string | Blob | VideoChunk | undefined, ack: (() => void) | undefined) => {
        if (!currentSocket()) return;
        if (message.type === "ready") {
          attempts = 0;
          wsReadyReceived = true;
          setStatus("connected");
          setE2eeActive(Boolean(channelState.session));
          setError("");
          setInfo(message.info);
          noteBridgeTime(connection, message.now);
          if (connection.device && !connection.proofs && message.info.requestProofsAvailable === true && channelState.session) {
            // Learnt over the encrypted channel, so nobody in between can turn
            // it on or off. From now on this phone's key stays on this phone.
            connection.proofs = true;
            try {
              if (localStorage.getItem(deviceStorageKey)) localStorage.setItem(deviceStorageKey, JSON.stringify({ version: 1, ...persistable(connection) }));
              sessionStorage.setItem(storageKey, JSON.stringify(persistable(connection)));
            } catch { /* Kept in memory for this tab. */ }
          }
          if (connection.device && !connection.source && validSource(message.info.vapidPublicKey)) {
            // Phones paired before address updates existed learn the key here.
            connection.source = message.info.vapidPublicKey;
            try {
              if (localStorage.getItem(deviceStorageKey)) localStorage.setItem(deviceStorageKey, JSON.stringify({ version: 1, ...persistable(connection) }));
              sessionStorage.setItem(storageKey, JSON.stringify(persistable(connection)));
            } catch { /* Kept in memory for this tab. */ }
          }
          const requests = onPhoneClock(message.requests, message.now);
          currentRequests.current = requests;
          setRequests(requests);
          if (watchId.current && !paused.current && visible() && activeRequest(watchId.current, requests)) {
            transportWatchId.current = watchId.current;
            sendWire(ws, { type: "watch", requestId: watchId.current, ...(viewport.current && message.info.liveViewAvailable ? { viewport: viewport.current } : {}), ...(message.info.streamAvailable ? { stream: true } : {}), ...(message.info.streamAvailable && message.info.frameAcks ? { acks: true } : {}), ...(message.info.streamAvailable && message.info.webpAvailable && supportsWebp() ? { webp: true } : {}), ...(message.info.streamAvailable && message.info.h264Available && !h264Errors.current.disabled && supportsH264() ? { h264: true } : {}) });
          }
        } else if (message.type === "requests") {
          noteBridgeTime(connection, message.now);
          const requests = onPhoneClock(message.requests, message.now);
          currentRequests.current = requests;
          setRequests(requests);
          if (navigationAttempt.current && !activeRequest(navigationAttempt.current.requestId, requests)) {
            abandonNavigation();
            freshFrame.current = null;
          }
        }
        else if (message.type === "controls" && !navigationAttempt.current && receivingBrowser() && freshFrame.current?.socket === ws && message.requestId === watchId.current && message.inspectionId === inspectionAttempt.current) {
          inspectionAttempt.current = null;
          setPageControls({ requestId: message.requestId, snapshot: message.snapshot });
          setFocusedControl(null); setControlsBusy(false); setControlsError("");
        } else if (message.type === "focused" && !navigationAttempt.current && receivingBrowser() && freshFrame.current?.socket === ws && message.requestId === watchId.current && message.snapshotId === focusAttempt.current?.snapshotId && message.controlId === focusAttempt.current?.controlId) {
          focusAttempt.current = null;
          setFocusedControl(message); setFocusBusy(false); setFocusBlocked(false); setControlsError("");
        }
        else if (message.type === "tabs" && receivingBrowser() && message.requestId === watchId.current && Array.isArray(message.tabs)) {
          setTabs(message.tabs.filter(tab => tab && typeof tab.id === "string" && typeof tab.title === "string" && typeof tab.origin === "string").slice(0, 12));
        }
        else if (message.type === "selection" && receivingBrowser() && message.requestId === watchId.current && message.copyId === copyAttempt.current?.id) {
          endCopy(typeof message.text === "string" ? message.text : "");
        }
        else if (message.type === "form-state" && receivingBrowser() && message.requestId === watchId.current && message.state) {
          setFormState({ requestId: message.requestId, state: message.state });
        }
        else if (message.type === "form-result" && receivingBrowser() && message.requestId === watchId.current && message.submitId === formAttempt.current?.id) {
          if (message.state) setFormState({ requestId: message.requestId, state: message.state });
          endForm({ ok: message.ok === true, message: message.message, state: message.state });
        }
        else if (message.type === "fill-result" && receivingBrowser() && message.requestId === watchId.current && message.fillId === fillAttempt.current?.id) {
          endFill({ ok: message.ok === true, message: typeof message.message === "string" ? message.message : undefined });
        }
        else if (message.type === "declined" && message.declineId === declineAttempt.current?.id) {
          endDecline({ ok: message.ok === true, message: typeof message.message === "string" ? message.message : undefined });
        }
        else if (message.type === "editable" && receivingBrowser() && message.requestId === watchId.current) {
          setTypingTarget({ requestId: message.requestId, editable: message.editable === true, kind: message.kind, at: Date.now() });
        }
        else if (message.type === "navigated" && receivingBrowser()) {
          const pending = navigationAttempt.current;
          if (!pending || pending.socket !== ws || pending.source !== connection ||
            pending.requestId !== message.requestId || pending.navigationId !== message.navigationId ||
            pending.result || typeof message.frameEpoch !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(message.frameEpoch) ||
            message.frameEpoch === pending.previousEpoch || typeof message.ok !== "boolean") return;
          pending.result = { frameEpoch: message.frameEpoch, ok: message.ok, message: message.message };
          expectedFrameEpoch.current = message.frameEpoch;
        }
        else if (
          message.type === "frame" && media !== undefined &&
          receivingBrowser() &&
          message.requestId === watchId.current
        ) {
          const pending = navigationAttempt.current;
          if (pending && (!pending.result || message.frameEpoch !== pending.result.frameEpoch)) { ack?.(); return; }
          if (expectedFrameEpoch.current && message.frameEpoch !== expectedFrameEpoch.current) { ack?.(); return; }
          if (pending) {
            if (pending.timer) clearTimeout(pending.timer);
            setNavigationError(pending.result?.ok ? "" : pending.result?.message || "The website could not be navigated. Check the page before trying again.");
            navigationAttempt.current = null;
            setNavigationBusy(false);
          }
          freshFrame.current = { socket: ws, requestId: message.requestId, navigationAvailable: message.navigationAvailable, frameEpoch: message.frameEpoch };
          if (uncertainNavigation.current?.resumed && uncertainNavigation.current.source === connection && uncertainNavigation.current.requestId === message.requestId) {
            uncertainNavigation.current = null;
            setNavigationUncertain(false);
          }
          setNavigationAvailable(message.navigationAvailable === true);
          setFrame({ requestId: message.requestId, width: message.width, height: message.height, url: message.url, frameEpoch: message.frameEpoch, navigationAvailable: message.navigationAvailable, gestures: message.gestures === true, addressInView: message.addressInView === true }, media, ack);
        }
        // A frame the view will not show is still done with.
        else if (message.type === "frame") ack?.();
        else if (message.type === "error" && !paused.current && visible()) {
          if (navigationAttempt.current) {
            pauseBrowser();
            errorCallback.current("Navigation was not confirmed. Resume and check the website before trying again.");
            return;
          }
          // A fresh watch may be refused while an earlier accepted operation
          // drains, or another phone owns the browser. Keep explicit retry.
          if (transportWatchId.current && !freshFrame.current) pauseBrowser();
          inspectionAttempt.current = null; focusAttempt.current = null;
          setControlsBusy(false); setFocusBusy(false); setControlsError(message.message);
          endForm({ ok: false, message: message.message });
          endFill({ ok: false, message: message.message });
          endCopy(null);
          errorCallback.current(message.message);
        }
      };
      let pendingAckSeq = -1;
      let ackScheduled = false;
      const scheduleAck = (seq: number) => {
        if (seq > pendingAckSeq) pendingAckSeq = seq;
        if (ackScheduled) return;
        ackScheduled = true;
        queueMicrotask(() => {
          ackScheduled = false;
          const confirmed = pendingAckSeq;
          pendingAckSeq = -1;
          if (confirmed >= 0 && currentSocket() && ws.readyState === WebSocket.OPEN) {
            sendWire(ws, { type: "frame-ack", seq: confirmed });
          }
        });
      };
      const parseBinary = (buffer: ArrayBuffer) => {
        const binary = readBinaryMedia(buffer);
        if (!binary) return;
        const message: ServerMessage = { ...binary.header, data: "" };
        const seq = binary.header.seq;
        let ack: (() => void) | undefined;
        if (typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0) {
          let sent = false;
          ack = () => {
            if (sent) return;
            sent = true;
            scheduleAck(seq);
          };
        }
        if (binary.kind === "video") {
          const chunk: VideoChunk = {
            data: binary.data,
            key: binary.header.key === true,
            ...(binary.header.avcC ? { avcC: binary.header.avcC } : {}),
            ...(binary.header.codedWidth ? { codedWidth: binary.header.codedWidth } : {}),
            ...(binary.header.codedHeight ? { codedHeight: binary.header.codedHeight } : {}),
          };
          handleDecoded(message, chunk, ack);
          return;
        }
        handleDecoded(message, binary.image, ack);
      };
      ws.onmessage = (event) => {
        if (!currentSocket()) return;
        if (!useE2ee) {
          if (typeof event.data !== "string") { parseBinary(event.data); return; }
          let message: ServerMessage;
          try { message = JSON.parse(event.data) as ServerMessage; } catch { return; }
          const mime = message.type === "frame" && message.mime === "image/webp" ? "image/webp" : "image/jpeg";
          const image = message.type === "frame" && typeof message.data === "string" ? `data:${mime};base64,${message.data}` : undefined;
          handleDecoded(message, image, undefined);
          return;
        }
        const rawData = event.data;
        recvQueue = recvQueue.then(async () => {
          if (!currentSocket()) return;
          if (!channelState.session) {
            const handshake = pendingHandshake ?? claimed?.pendingHandshake ?? null;
            if (typeof rawData !== "string" || !handshake || !connection.e2ee || !connection.device) {
              ws.close(4003, "Encrypted channel required");
              return;
            }
            let hello: Record<string, unknown>;
            try { hello = JSON.parse(rawData) as Record<string, unknown>; } catch { ws.close(4003, "Invalid handshake"); return; }
            if (hello.type !== "e2ee-ready" || hello.version !== E2EE_VERSION || !isValidE2eePublicKey(hello.ephemeralPublicKey) || !isValidE2eeNonce(hello.nonce)) {
              ws.close(4003, "Encrypted channel required");
              return;
            }
            pendingHandshake = null;
            if (claimed) claimed.pendingHandshake = null;
            channelState.session = await deriveE2eeSession({
              role: "client",
              deviceId: connection.device.id,
              localStaticPrivate: handshake.staticPrivate,
              remoteStaticPublic: connection.e2ee.bridgePublicKey,
              localEphemeralPrivate: handshake.ephemPrivate,
              remoteEphemeralPublic: hello.ephemeralPublicKey,
              bridgePublicKey: connection.e2ee.bridgePublicKey,
              devicePublicKey: connection.e2ee.publicKey,
              clientNonce: handshake.clientNonce,
              serverNonce: hello.nonce,
            });
            return;
          }
          if (typeof rawData !== "string") {
            const plain = await channelState.session.decryptBinary(new Uint8Array(rawData as ArrayBuffer));
            const buffer = plain.byteOffset === 0 && plain.byteLength === plain.buffer.byteLength
              ? (plain.buffer as ArrayBuffer)
              : (plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.byteLength) as ArrayBuffer);
            parseBinary(buffer);
            return;
          }
          const envelope = JSON.parse(rawData) as Record<string, unknown>;
          const decrypted = await channelState.session.decryptJson(envelope) as ServerMessage;
          const mime = decrypted.type === "frame" && decrypted.mime === "image/webp" ? "image/webp" : "image/jpeg";
          const image = decrypted.type === "frame" && typeof decrypted.data === "string" ? `data:${mime};base64,${decrypted.data}` : undefined;
          handleDecoded(decrypted, image, undefined);
        }).catch(() => {
          if (currentSocket() && ws.readyState === WebSocket.OPEN) ws.close(4003, "Encrypted channel verification failed");
        });
      };
      ws.onerror = () => {
        if (!currentSocket()) return;
        setError(
          "Cannot reach your computer. Check that the bridge and your secure tunnel are running.",
        );
      };
      ws.onclose = (event) => {
        if (!currentSocket()) return;
        endDecline({ ok: false, message: declineUnconfirmed });
        transportWatchId.current = null;
        freshFrame.current = null;
        setTypingTarget(null);
        if (navigationAttempt.current) {
          paused.current = true;
          setBrowserPaused(true);
          abandonNavigation("Navigation was not confirmed. Resume and check the website before trying again.");
        }
        setFrame(null);
        // Reconnecting to the same request does not confirm a failed/pending
        // browser focus. A full source/watch change resets the gate separately.
        clearControls(false);
        setE2eeActive(false);
        if (event.code === 4003 && (keyMissing || claimed?.keyMissing)) {
          invalidatePairing(connection, new MissingPhoneKey().message);
          return;
        }
        if (event.code === 4003) {
          setStatus("error");
          setError("End-to-end encryption verification failed. Pair again from your computer if its keys changed.");
          return;
        }
        // Only a key the computer refused ends the pairing. A bridge before 0.14.1
        // closed a socket that was slow to authenticate, such as on a weak
        // signal, the same way: that phone keeps its key and tries again.
        if ((event.code === 4001 && event.reason !== "Authentication timeout") || event.code === 4401) {
          invalidatePairing(
            connection,
            connection.device
              ? "This phone\u2019s pairing expired or was revoked. Open a fresh pairing link from your computer."
              : "Pairing was rejected. Open a fresh pairing link from your computer.",
          );
          return;
        }
        // The phone closed it before authenticating: IndexedDB would not hand over
        // its key. Said here, since the computer is not the one to blame.
        if (event.code === 4000 && event.reason === "Encrypted channel setup failed") setError(new KeyStoreUnavailable().message);
        attempts += 1;
        setStatus("reconnecting");
        // The computer's address may have changed: a notification carries the new one.
        void followAddress.current(connection);
        retry = setTimeout(
          open,
          Math.min(1000 * 2 ** Math.min(attempts, 4), 15000),
        );
      };
      if (claimed) {
        if (ws.readyState === WebSocket.OPEN && !claimed.authStarted) sendAuth();
        if (claimed.buffered.length) {
          const queued = claimed.buffered.splice(0);
          for (const ev of queued) ws.onmessage?.(ev);
        }
      }
    };
    if (sourceChanged) {
      currentRequests.current = [];
      setRequests([]);
      setInfo(null);
      abandonNavigation("", true);
      setNavigationAvailable(false);
    }
    setFrame(null);
    clearControls(sourceChanged);
    setError("");
    open();
    // HTTP verifies pairing too, and provides a useful error when a socket is blocked.
    // Started after open() so WS connects first; skips duplicate state updates once WS ready arrived.
    if (sourceChanged) void Promise.all([
      api<BridgeInfo>("/api/info"),
      api<LoginRequest[] | { requests: LoginRequest[]; now?: string }>("/api/requests"),
    ])
      .then(([bridgeInfo, result]) => {
        if (!stopped && !wsReadyReceived && currentConnection.current === connection) {
          setInfo(bridgeInfo);
          if (!Array.isArray(result)) noteBridgeTime(connection, result.now);
          setRequests(Array.isArray(result) ? result : onPhoneClock(result.requests, result.now));
        }
      })
      .catch((reason: unknown) => {
        if (!stopped && currentConnection.current === connection)
          setError(
            reason instanceof Error
              ? reason.message
              : "Could not connect to the bridge.",
          );
      });
    return () => {
      stopped = true;
      clearTimeout(retry);
      current?.close();
      endDecline({ ok: false, message: declineUnconfirmed });
      if (socket.current === current) socket.current = null;
    };
  }, [connection, api, invalidatePairing, clearControls, setFocusBlocked, transportEpoch, visible, activeRequest, pauseBrowser, abandonNavigation, endDecline]);

  const connect = async (
    value: Connection,
    options?: { remember: boolean; name: string; notificationSubscription?: PushSubscriptionJSON; signal?: AbortSignal },
  ) => {
    const attempt = ++connectionAttempt.current;
    const superseded = () => attempt !== connectionAttempt.current || options?.signal?.aborted === true;
    if (superseded()) throw new Error("Pairing was cancelled. Your current connection is unchanged.");
    const checked = validateConnection(value.url, value.token);
    let next = checked;
    if (options?.remember) {
      if (value.device)
        throw new Error(
          "Use the owner token from your bridge to create a new remembered device.",
        );
      const generatedE2ee = await createPhoneKey();
      let result: DevicePairResult & { info?: BridgeInfo };
      try {
        result = await callBridge<DevicePairResult & { info?: BridgeInfo }>(checked, "/api/devices", {
          method: "POST",
          body: JSON.stringify({
            name: options.name.trim() || "My phone",
            ...(options.notificationSubscription ? { notificationSubscription: options.notificationSubscription } : {}),
            ...(generatedE2ee ? { e2eePublicKey: generatedE2ee.publicKey } : {}),
          }),
        });
      } catch (reason) {
        if (reason instanceof BridgeError && reason.status === 404)
          throw new Error(
            "This bridge does not support remembered phones yet. Update Keep Safe on your computer, or connect without remembering.",
          );
        throw reason;
      }
      if (
        !result.device ||
        !result.token ||
        !Number.isFinite(Date.parse(result.device.expiresAt)) ||
        Date.parse(result.device.expiresAt) <= Date.now()
      )
        throw new Error(
          "The bridge returned invalid device details. Update the bridge and try again.",
        );
      const pinnedE2ee = generatedE2ee && isValidE2eePublicKey(result.info?.e2eePublicKey)
        ? { ...generatedE2ee, bridgePublicKey: result.info.e2eePublicKey }
        : undefined;
      next = {
        ...validateConnection(checked.url, result.token),
        device: result.device,
        // Stored now, so the saved pairing does not change after the first connection.
        ...(validSource(result.info?.vapidPublicKey) ? { source: result.info.vapidPublicKey } : {}),
        ...(pinnedE2ee ? { e2ee: pinnedE2ee } : {}),
      };
      if (superseded()) {
        await callBridge(checked, `/api/devices/${encodeURIComponent(result.device.id)}/revoke`, { method: "POST", body: "{}" }).catch(() => {});
        throw new Error("Pairing changed before this phone could be remembered. Check the current connection and try again.");
      }
      try {
        // Only the newly issued device secret may enter persistent storage.
        clearPairingStorage();
        localStorage.setItem(
          deviceStorageKey,
          JSON.stringify({ version: 1, ...persistable(next) }),
        );
      } catch {
        await callBridge(
          checked,
          `/api/devices/${encodeURIComponent(result.device.id)}/revoke`,
          { method: "POST", body: "{}" },
        ).catch(() => {});
        throw new Error(
          "This browser blocked persistent storage. Connect without remembering, or allow site storage and try again.",
        );
      }
    } else clearPairingStorage();
    adopt(next);
  };
  const adopt = (next: Connection) => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(persistable(next)));
    } catch {
      /* Memory-only pairing is supported. */
    }
    storeNotice("");
    setPairingNotice("");
    setPairingError("");
    watchId.current = null;
    abandonNavigation("", true);
    setNavigationAvailable(false);
    setConnection(next);
  };
  /** Moves a paired phone to the computer's new address. The key stays the same. */
  followAddress.current = async (source: Connection, record?: { sourceKey?: unknown; url?: unknown } | null) => {
    if (!source.device || !source.source) return;
    const found = record ?? await notifiedAddress();
    if (!found || found.sourceKey !== source.source || typeof found.url !== "string" || currentConnection.current !== source) return;
    let url: string;
    try { url = validateBridgeUrl(found.url); } catch { return; }
    if (url === source.url) return;
    const next: Connection = { ...source, url };
    try { if (localStorage.getItem(deviceStorageKey)) localStorage.setItem(deviceStorageKey, JSON.stringify({ version: 1, ...persistable(next) })); }
    catch { /* The move still applies to this tab. */ }
    adopt(next);
  };
  const keepPairing = (next: Connection) => {
    clearPairingStorage();
    try { localStorage.setItem(deviceStorageKey, JSON.stringify({ version: 1, ...persistable(next) })); }
    catch { /* Private browsing: paired until this tab closes. */ }
    adopt(next);
  };
  /** The owner's answer to a link for another computer. */
  const answerSwitch = (change: boolean) => {
    const pending = pairingSwitch;
    if (!pending) return false;
    connectionAttempt.current++;
    setPairingSwitch(null);
    if (change) {
      // Only a key of the phone's own is remembered, never an owner key from a link.
      if (pending.next.device) keepPairing(pending.next);
      else adopt(pending.next);
      return true;
    }
    if (pending.next.device) void callBridge(pending.next, `/api/devices/${encodeURIComponent(pending.next.device.id)}/revoke`, { method: "POST", body: "{}" }).catch(() => {});
    if (previousPairing.current) adopt(previousPairing.current);
    return false;
  };
  /** Trades a one-time code for this phone's own revocable key. A phone that is
   * already paired with that computer keeps its key and only changes address. */
  const pairWithCode = async (invite: PairingInvite, name = defaultDeviceName(), fromLink = false) => {
    const attempt = ++connectionAttempt.current;
    setPairingBusy(true);
    setPairingError("");
    try {
      const url = validateBridgeUrl(invite.url);
      const existing = currentConnection.current ?? previousPairing.current;
      // A pairing whose key IndexedDB lost cannot be kept, only replaced.
      const keyKept = existing?.e2ee ? await phonePrivateKey(existing.e2ee).then(() => true, () => false) : true;
      const localE2ee = (keyKept ? existing?.e2ee : undefined) ?? await createPhoneKey();
      const again = keyKept ? await relinkProof(existing, invite.code, url, localE2ee?.publicKey) : undefined;
      // A link that names the computer's key can only be checked with keys of the phone's own.
      if (invite.key && !localE2ee) throw new Error("This browser cannot check which computer it is pairing with. Open the link in an up-to-date browser.");
      let response: Response;
      try {
        response = await fetch(`${url}/api/pair`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: invite.code,
            name: name.trim().slice(0, 60) || defaultDeviceName(),
            ...(again ? { device: again } : {}),
            ...(localE2ee ? { e2eePublicKey: localE2ee.publicKey, sealed: true } : {}),
          }),
          credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(15000),
        });
      } catch {
        throw new Error("Could not reach your computer. Check that it is awake and online, then run keep-safe pair there for a fresh code.");
      }
      const body = (await response.json().catch(() => ({}))) as Partial<DevicePairResult> & { error?: string; relinked?: boolean; replaced?: boolean; proof?: unknown; info?: BridgeInfo; sealedToken?: unknown };
      if (response.status === 404) throw new Error("Keep Safe on your computer is out of date. Update it, then pair again.");
      if (!response.ok) throw new Error(body.error || "That code did not work. Create a fresh one on your computer.");
      // The network says which key the computer has; the link, read off the
      // computer's own screen, says which key it must be. Only that one is kept.
      const bridgeKey = body.info?.e2eePublicKey;
      if (invite.key && !(isValidE2eePublicKey(bridgeKey) && await e2eeKeyFingerprint(bridgeKey).catch(() => "") === invite.key))
        throw new Error("That computer could not prove it is the one showing this code, so nothing was saved. Run keep-safe pair there for a fresh code.");
      // Nothing of this phone's has been sent so far, and nothing is unless this holds.
      if (body.relinked && !(existing && again && await relinkConfirmed(existing, invite.code, url, body)))
        throw new Error("That link is not from the computer this phone is paired with, so it was not used.");
      let token = body.relinked ? existing?.token : body.token;
      if (!body.relinked && (body.sealedToken !== undefined || invite.key)) {
        // A computer that names its key in the link also encrypts the phone's
        // new key to this phone. A plain key in that answer was readable on the
        // way here, so it is not taken.
        token = localE2ee && body.device && typeof body.device.id === "string" && isValidE2eePublicKey(bridgeKey) && body.token === undefined
          ? await phonePrivateKey(localE2ee).then(localStaticPrivate => openPairingSecret({ localStaticPrivate, remoteStaticPublic: bridgeKey, bridgePublicKey: bridgeKey, devicePublicKey: localE2ee.publicKey, deviceId: body.device!.id, code: invite.code }, body.sealedToken)).catch(() => undefined)
          : undefined;
        if (!token || !/^[a-f0-9]{64}$/.test(token))
          throw new Error("Your computer\u2019s answer could not be opened by this phone, so nothing was saved. Run keep-safe pair there for a fresh code.");
      }
      if (!body.device || !token || !Number.isFinite(Date.parse(body.device.expiresAt)))
        throw new Error("Your computer sent an unexpected answer. Update Keep Safe there and try again.");
      if (attempt !== connectionAttempt.current) throw new Error("Pairing was replaced by a newer attempt.");
      const pinnedE2ee = localE2ee && isValidE2eePublicKey(body.info?.e2eePublicKey)
        ? { publicKey: localE2ee.publicKey, ...(localE2ee.privateKey ? { privateKey: localE2ee.privateKey } : {}), bridgePublicKey: body.info.e2eePublicKey }
        : body.relinked ? existing?.e2ee : undefined;
      const next: Connection = {
        ...validateConnection(url, token),
        device: { ...body.device, current: true },
        ...(validSource(body.info?.vapidPublicKey) ? { source: body.info.vapidPublicKey } : {}),
        ...(pinnedE2ee ? { e2ee: pinnedE2ee } : {}),
        // A computer that sealed this phone's key takes only signed requests from it.
        ...((!body.relinked && body.sealedToken !== undefined) || (body.relinked && existing?.proofs) ? { proofs: true as const } : {}),
      };
      setPendingInvite(null);
      // The computer this phone was paired with, which paired it afresh at a new address.
      const sameComputer = !body.relinked && body.replaced === true && !!existing && !!again && await replacedConfirmed(existing, invite.code, url, body);
      // Another computer, from a link. Whoever runs it chooses what this phone is asked to sign in to.
      if (fromLink && !body.relinked && !sameComputer && existing?.device && existing.url !== url) {
        setPairingSwitch({ next, from: new URL(existing.url).host, to: new URL(url).host });
        return false;
      }
      keepPairing(next);
      return true;
    } catch (reason) {
      if (attempt === connectionAttempt.current) {
        const message = reason instanceof Error ? reason.message : "Pairing failed. Try again.";
        // A link that did not work changes nothing for a phone that was paired before it.
        if (fromLink && previousPairing.current) {
          const kept = previousPairing.current;
          setPendingInvite(null);
          adopt(kept);
          setPairingNotice(`${message} ${stillPaired}`);
        } else setPairingError(message);
      }
      return false;
    } finally {
      if (attempt === connectionAttempt.current) setPairingBusy(false);
    }
  };
  const disconnect = () => {
    connectionAttempt.current++;
    clearPairingStorage();
    storeNotice("");
    setPairingNotice("");
    watchId.current = null;
    setConnection(null);
    setInfo(null);
    setFrame(null);
    abandonNavigation("", true);
    setNavigationAvailable(false);
    clearControls();
    setRequests(demoRequests());
    setStatus("demo");
    setError("");
  };
  const forgetDevice = async () => {
    const previous = connection;
    // Forget the local secret immediately, even if the computer is offline.
    disconnect();
    if (!previous?.device) return true;
    try {
      await callBridge(
        previous,
        `/api/devices/${encodeURIComponent(previous.device.id)}/revoke`,
        { method: "POST", body: "{}" },
      );
      return true;
    } catch {
      return false;
    }
  };
  const send = useCallback((message: ClientMessage) => {
    // Navigation must use its correlated intent/epoch lifecycle below.
    if (message.type === "navigate") return false;
    const remoteAction = ["click", "scroll", "touch", "mouse", "tab", "close-tab", "copy-selection", "text", "key", "inspect-controls", "inspect-form", "form-submit", "form-sso", "fill", "focus", "resize"].includes(message.type);
    if (remoteAction && (navigationAttempt.current || paused.current || !visible() || !watchId.current ||
      transportWatchId.current !== watchId.current || !activeRequest(watchId.current) ||
      freshFrame.current?.socket !== socket.current || freshFrame.current?.requestId !== watchId.current ||
      socketSource.current !== currentConnection.current)) {
      errorCallback.current(navigationAttempt.current ? "Wait for website navigation to finish." : paused.current || !visible()
        ? "Resume the browser before sending input."
        : "Wait for a fresh browser image before sending input.");
      return false;
    }
    if (socket.current?.readyState !== WebSocket.OPEN) {
      errorCallback.current(
        "Your computer is disconnected. Input was not sent.",
      );
      return false;
    }
    // A tap shows the owner where typing will land, however it was sent.
    const tap = message.type === "click" || ((message.type === "touch" || message.type === "mouse") && message.tap === true);
    const recoversFocus = tap ||
      (message.type === "key" && (message.key === "Tab" || message.key === "Shift+Tab"));
    if ((focusBlockedRef.current || focusAttempt.current !== null) && !recoversFocus &&
        (message.type === "text" || message.type === "key" || message.type === "fill")) {
      const notice = "Confirm a field before sending input.";
      setControlsError(notice);
      errorCallback.current(notice);
      return false;
    }
    if (tap) setTypingTarget(null);
    if (tap || message.type === "key") {
      focusAttempt.current = null; setFocusedControl(null); setFocusBusy(false);
      if (recoversFocus) { setFocusBlocked(false); setControlsError(""); }
    }
    return sendWire(socket.current, message);
  }, [setFocusBlocked, visible, activeRequest, sendWire]);
  /** Asks the bridge for the text selected on the page. Resolves to null when
   * it could not be asked or did not answer. Nothing is kept here. */
  const copySelection = useCallback(() => new Promise<string | null>(resolve => {
    endCopy(null);
    const id = crypto.randomUUID();
    copyAttempt.current = { id, resolve, timer: setTimeout(() => { if (copyAttempt.current?.id === id) endCopy(null); }, 4000) };
    if (!send({ type: "copy-selection", copyId: id })) endCopy(null);
  }), [endCopy, send]);
  /** Fills a saved login's value into the field that has the focus. The bridge
   * types it only while that field is on `expectedOrigin`. */
  const fillField = useCallback((value: string, secret: boolean, expectedOrigin: string) => new Promise<{ ok: boolean; message?: string }>(resolve => {
    endFill({ ok: false, message: "Replaced by a newer fill." });
    if (!currentInfo.current?.checkedFillAvailable) { resolve({ ok: false, message: "Update Keep Safe on your computer to fill saved logins here." }); return; }
    const id = crypto.randomUUID();
    fillAttempt.current = { id, resolve, timer: setTimeout(() => { if (fillAttempt.current?.id === id) endFill({ ok: false, message: "The browser took too long to answer. Check the page." }); }, 12000) };
    if (!send({ type: "fill", fillId: id, value, secret, expectedOrigin })) endFill({ ok: false, message: "The browser is not ready yet. Wait a moment and try again." });
  }), [endFill, send]);
  /** Sends guided form values to the bridge to type and submit with trusted input. */
  const submitForm = useCallback((values: FormSubmitValue[], expectedOrigin?: string) => new Promise<{ ok: boolean; message?: string; state?: FormState }>(resolve => {
    endForm({ ok: false, message: "Replaced by a newer submission." });
    const id = crypto.randomUUID();
    setFormBusy(true);
    formAttempt.current = {
      id,
      resolve,
      timer: setTimeout(() => {
        if (formAttempt.current?.id === id) endForm({ ok: false, message: "The browser took too long to answer. Check the live browser." });
      }, 15000),
    };
    const sent = send({ type: "form-submit", submitId: id, values, ...(expectedOrigin ? { expectedOrigin } : {}) });
    if (!sent) endForm({ ok: false, message: "The browser is not ready yet. Wait a moment and try again." });
  }), [endForm, send]);
  /** Clicks a detected Google, GitHub, or Apple sign-in button and waits for the resulting page state. */
  const startSso = useCallback((provider: SsoProvider, expectedOrigin?: string) => new Promise<{ ok: boolean; message?: string; state?: FormState }>(resolve => {
    endForm({ ok: false, message: "Replaced by a newer submission." });
    const id = crypto.randomUUID();
    setFormBusy(true);
    formAttempt.current = {
      id,
      resolve,
      timer: setTimeout(() => {
        if (formAttempt.current?.id === id) endForm({ ok: false, message: "The browser took too long to open the sign-in page. Check the live browser." });
      }, 15000),
    };
    const sent = send({ type: "form-sso", submitId: id, provider, ...(expectedOrigin ? { expectedOrigin } : {}) });
    if (!sent) endForm({ ok: false, message: "The browser is not ready yet. Wait a moment and try again." });
  }), [endForm, send]);
  const inspectForm = useCallback(() => {
    if (currentInfo.current?.formFillAvailable) send({ type: "inspect-form" });
  }, [send]);
  const watch = useCallback((requestId: string | null) => {
    if (watchId.current === requestId) return;
    watchId.current = requestId;
    if (navigationAttempt.current) {
      pauseBrowser();
    } else abandonNavigation();
    if (requestId && uncertainNavigation.current && uncertainNavigation.current.requestId !== requestId) {
      uncertainNavigation.current = null;
      setNavigationUncertain(false);
    }
    setNavigationAvailable(false);
    transportWatchId.current = null;
    freshFrame.current = null;
    setFrame(null);
    setTypingTarget(null);
    clearControls();
    if (socket.current?.readyState === WebSocket.OPEN && socketSource.current === currentConnection.current) {
      const canWatch = requestId && !paused.current && visible() && activeRequest(requestId);
      if (canWatch) transportWatchId.current = requestId;
      sendWire(
        socket.current,
        canWatch ? { type: "watch", requestId, ...(viewport.current && currentInfo.current?.liveViewAvailable ? { viewport: viewport.current } : {}), ...(currentInfo.current?.streamAvailable ? { stream: true } : {}), ...(currentInfo.current?.streamAvailable && currentInfo.current.frameAcks ? { acks: true } : {}), ...(currentInfo.current?.streamAvailable && currentInfo.current.webpAvailable && supportsWebp() ? { webp: true } : {}), ...(currentInfo.current?.streamAvailable && currentInfo.current.h264Available && !h264Errors.current.disabled && supportsH264() ? { h264: true } : {}) } : { type: "unwatch" },
      );
    }
  }, [clearControls, visible, activeRequest, abandonNavigation, pauseBrowser, sendWire]);
  /** The live view reports the space it has. Used when the next browser opens,
   * and to resize one that is already on screen. */
  const setViewport = useCallback((next: ViewportRequest | null) => {
    const previous = viewport.current;
    viewport.current = next;
    if (!next) return;
    if (previous && previous.width === next.width && previous.height === next.height && (previous.scale ?? 1) === (next.scale ?? 1)) return;
    if (currentInfo.current?.liveViewAvailable && freshFrame.current && socket.current?.readyState === WebSocket.OPEN && freshFrame.current.socket === socket.current && !navigationAttempt.current && !paused.current)
      sendWire(socket.current, { type: "resize", width: next.width, height: next.height, ...(next.scale ? { scale: next.scale } : {}) });
  }, [sendWire]);
  const navigateBrowser = useCallback((direction: NavigationDirection) => {
    const ws = socket.current;
    const source = currentConnection.current;
    const requestId = watchId.current;
    if (!["back", "forward", "reload"].includes(direction) || navigationAttempt.current ||
      paused.current || !visible() || !source || !requestId || !activeRequest(requestId) ||
      !ws || ws.readyState !== WebSocket.OPEN || socketSource.current !== source ||
      transportWatchId.current !== requestId || freshFrame.current?.socket !== ws ||
      freshFrame.current?.requestId !== requestId || freshFrame.current?.navigationAvailable !== true ||
      currentInfo.current?.navigationAvailable !== true) return false;
    const pending: NavigationAttempt = { navigationId: crypto.randomUUID(), requestId, source, socket: ws, previousEpoch: freshFrame.current.frameEpoch };
    navigationAttempt.current = pending;
    freshFrame.current = null;
    expectedFrameEpoch.current = null;
    setNavigationBusy(true);
    setNavigationError("");
    setFrame(null);
    clearControls(false);
    setFocusBlocked(true);
    pending.timer = setTimeout(() => {
      if (navigationAttempt.current !== pending) return;
      pauseBrowser();
      errorCallback.current("Navigation was not confirmed. Resume and check the website before trying again.");
    }, 15000);
    try {
      if (!sendWire(ws, { type: "navigate", direction, navigationId: pending.navigationId })) throw new Error();
      return true;
    } catch {
      pauseBrowser();
      return false;
    }
  }, [visible, activeRequest, clearControls, setFocusBlocked, pauseBrowser, sendWire]);
  const resumeBrowser = useCallback((requestId: string) => {
    if (!paused.current || !visible() || !currentConnection.current ||
      watchId.current !== requestId || !activeRequest(requestId)) return false;
    paused.current = false;
    if (uncertainNavigation.current?.source === currentConnection.current && uncertainNavigation.current.requestId === requestId)
      uncertainNavigation.current.resumed = true;
    setBrowserPaused(false);
    setFrame(null);
    clearControls(false);
    // Another controller or the website may have moved focus while paused.
    // A fresh image alone does not confirm a safe destination for text/keys.
    setFocusBlocked(true);
    retireTransport();
    return true;
  }, [visible, activeRequest, clearControls, setFocusBlocked, retireTransport]);
  const inspectControls = () => {
    if (navigationAttempt.current || paused.current || !visible() || freshFrame.current?.socket !== socket.current) return;
    inspectionAttempt.current = crypto.randomUUID(); focusAttempt.current = null;
    setPageControls(null); setFocusedControl(null); setFocusBusy(false); setControlsError("");
    const sent = send({ type: "inspect-controls", inspectionId: inspectionAttempt.current, includeFrames: true });
    setControlsBusy(sent);
  };
  const focusControl = (snapshotId: string, controlId: string) => {
    if (navigationAttempt.current || paused.current || !visible() || freshFrame.current?.socket !== socket.current) return;
    focusAttempt.current = { snapshotId, controlId }; setFocusBlocked(true);
    setFocusedControl(null); setControlsError("");
    setFocusBusy(send({ type: "focus", snapshotId, controlId }));
  };
  useEffect(() => {
    if (!controlsBusy && !focusBusy) return;
    const timer = setTimeout(() => {
      inspectionAttempt.current = null; focusAttempt.current = null;
      setControlsBusy(false); setFocusBusy(false);
      setControlsError("The browser did not confirm the action. Refresh page controls before trying again.");
    }, 8000);
    return () => clearTimeout(timer);
  }, [controlsBusy, focusBusy]);
  /** Declines a request and leaves its agent a note. It goes over the socket,
   * which is encrypted to the computer, and never in an HTTP body. */
  const declineWithNote = (requestId: string, note: string) => new Promise<{ ok: boolean; message?: string }>(resolve => {
    endDecline({ ok: false, message: "Replaced by a newer decline." });
    if (!currentInfo.current?.declineNotesAvailable) { resolve({ ok: false, message: "Update Keep Safe on your computer to send a note. You can decline without one." }); return; }
    // Not randomUUID: a page on plain HTTP over Tailscale does not have it.
    const id = randomNonce();
    const ws = socket.current;
    declineAttempt.current = { id, resolve, timer: setTimeout(() => { if (declineAttempt.current?.id === id) endDecline({ ok: false, message: declineUnconfirmed }); }, 15000) };
    if (status !== "connected" || !ws || socketSource.current !== currentConnection.current || !sendWire(ws, { type: "decline", requestId, declineId: id, note }))
      endDecline({ ok: false, message: "Your computer is disconnected. The request was not declined and your note was not sent." });
  });
  const action = async (
    requestId: string,
    actionName: "approve" | "deny" | "complete",
    options?: RequestActionOptions,
  ) => {
    if (actionName === "complete") {
      if (navigationAttempt.current?.requestId === requestId)
        throw new Error("Wait for website navigation to finish before handing back.");
      if (uncertainNavigation.current?.source === currentConnection.current && uncertainNavigation.current.requestId === requestId)
        throw new Error("Resume and check the website before handing back.");
    }
    if (!connection) {
      setRequests((previous) =>
        previous.map((request) =>
          request.id === requestId
            ? {
                ...request,
                status:
                  actionName === "approve"
                    ? "active"
                    : actionName === "deny"
                      ? "denied"
                      : "completed",
                updatedAt: new Date().toISOString(),
              }
            : request,
        ),
      );
      return;
    }
    if (actionName === "deny" && options?.note) {
      // The updated list follows the answer over the same socket.
      const result = await declineWithNote(requestId, options.note);
      if (!result.ok) throw new Error(result.message || declineUnconfirmed);
      return;
    }
    const updated = await api<LoginRequest>(`/api/requests/${encodeURIComponent(requestId)}/${actionName}`, {
      method: "POST",
      body: JSON.stringify(actionName === "complete" && options?.keepSignedIn ? { keepSignedIn: options.keepSignedIn } : {}),
    });
    if (updated && typeof updated.id === "string") {
      // The answer carries the computer's deadline. Left as it is, a computer
      // whose clock is behind shows the request as expired once it is approved.
      const answered = requestOnPhoneClock(connection, updated);
      const applyUpdate = (list: LoginRequest[]) => {
        const exists = list.some(item => item.id === answered.id);
        return exists ? list.map(item => item.id === answered.id ? answered : item) : [answered, ...list];
      };
      currentRequests.current = applyUpdate(currentRequests.current);
      setRequests(applyUpdate);
    }
    if (socket.current?.readyState !== WebSocket.OPEN) {
      const result = await api<LoginRequest[] | { requests: LoginRequest[]; now?: string }>(
        "/api/requests",
      );
      const next = Array.isArray(result) ? result : onPhoneClock(result.requests, result.now);
      currentRequests.current = next;
      setRequests(next);
    }
  };

  const clearHistory = async () => {
    const source = connection;
    const knownIds = new Set(requests.map(request => request.id));
    if (!source) {
      const time = Date.now();
      const remaining = requests.filter(request => !canClearHistory(request, time));
      setRequests(remaining);
      return {
        removed: requests.length - remaining.length,
        protected: remaining.filter(request => ["completed", "denied", "expired"].includes(request.status)).length,
      };
    }
    let result: HistoryCleanupResult;
    try {
      result = await api("/api/history/clear", { method: "POST", body: JSON.stringify({ confirm: true }) });
    } catch (reason) {
      if (reason instanceof BridgeError && reason.status === 404)
        throw new Error("Update the Keep Safe bridge on your computer to clear history.");
      throw reason;
    }
    if (currentConnection.current !== source)
      throw new Error("The connection changed. Check history on the current computer before trying again.");
    const retained = new Set(result.requests.map(request => request.id));
    // Keep requests that arrived over the live socket after this action began.
    setRequests(previous => currentConnection.current === source
      ? previous.filter(request => !knownIds.has(request.id) || retained.has(request.id))
      : previous);
    return { removed: result.removed, protected: result.protected };
  };

  return {
    connection,
    requests,
    info,
    status,
    e2eeActive,
    frame,
    /** The image for `frame`, updated without re-rendering. */
    screen: screen.current,
    /** The windows of the live session. More than one only after the website opened another. */
    tabs, copySelection,
    fillField, formState, formBusy, submitForm, startSso, inspectForm,
    navigationBusy, navigationError, navigationAvailable, navigationUncertain, navigateBrowser,
    browserPaused, browserVisible, resumeBrowser,
    pageControls, focusedControl, controlsBusy, focusBusy, focusBlocked, controlsError, inspectControls, focusControl,
    error,
    pairingNotice,
    pendingInvite, pairingBusy, pairingError, pairWithCode, pairingSwitch, answerSwitch,
    /** Claims the code this page was opened with. Safe to call twice. */
    claimPendingInvite: () => {
      if (!pendingInvite) return Promise.resolve(false);
      inviteClaim.current ??= pairWithCode(pendingInvite, defaultDeviceName(), true).finally(() => { inviteClaim.current = null; });
      return inviteClaim.current;
    },
    dropPendingInvite: () => setPendingInvite(null),
    clearPairingError: () => setPairingError(""),
    typingTarget, setViewport,
    /** Tries the computer again now, instead of after the growing wait between attempts. */
    reconnect: () => {
      if (!currentConnection.current || status === "connected" || status === "demo") return;
      setError("");
      setTransportEpoch(epoch => epoch + 1);
    },
    dismissPairingNotice: () => {
      storeNotice("");
      setPairingNotice("");
    },
    api,
    connect,
    disconnect,
    forgetDevice,
    send,
    watch,
    action,
    clearHistory,
    resetDemo: () => setRequests(demoRequests()),
  };
}

export function canClearHistory(request: LoginRequest, time: number): boolean {
  return ["completed", "denied", "expired"].includes(request.status) && Date.parse(request.expiresAt) <= time;
}

export type Workspace = ReturnType<typeof useWorkspace>;
