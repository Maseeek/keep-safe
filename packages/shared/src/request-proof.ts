/**
 * How a paired phone shows the bridge it holds its device key without sending
 * the key. Every HTTP request carries an HMAC over what it asks for, keyed by
 * SHA-256 of the device key: the phone computes that digest, and the bridge
 * already stores it. A tunnel that carries the request learns nothing it can
 * reuse: the time and a fresh nonce make each proof good once, and the body
 * hash keeps it from being attached to a different request.
 */

export const REQUEST_PROOF_SCHEME = 'KeepSafe-Proof';
/** How far a proof's time may be from the bridge's clock. The phone learns the
 * bridge's time from every request list and from a refused proof. */
export const REQUEST_PROOF_WINDOW_MS = 5 * 60_000;

export interface RequestProof { deviceId: string; time: number; nonce: string; signature: string }

export function requestProofMessage(method: string, path: string, time: number, nonce: string, bodyHash: string): string {
  return `keep-safe-request-v1\n${method.toUpperCase()}\n${path}\n${time}\n${nonce}\n${bodyHash}`;
}

/** What a phone signs to open its encrypted socket, bound to the handshake it sends. */
export function socketProofMessage(deviceId: string, publicKey: string, ephemeralPublicKey: string, nonce: string): string {
  return `keep-safe-socket-v1|${deviceId}|${publicKey}|${ephemeralPublicKey}|${nonce}`;
}

export function formatRequestProof(proof: RequestProof): string {
  return `${REQUEST_PROOF_SCHEME} ${proof.deviceId}:${proof.time}:${proof.nonce}:${proof.signature}`;
}

export function parseRequestProof(header: string | undefined): RequestProof | undefined {
  const match = /^KeepSafe-Proof ([a-f0-9-]{36}):(\d{1,16}):([A-Za-z0-9_-]{22}):([a-f0-9]{64})$/.exec(header ?? '');
  if (!match) return undefined;
  const time = Number(match[2]);
  if (!Number.isSafeInteger(time)) return undefined;
  return { deviceId: match[1], time, nonce: match[3], signature: match[4] };
}

export function usesRequestProof(header: string | undefined): boolean {
  return typeof header === 'string' && header.startsWith(`${REQUEST_PROOF_SCHEME} `);
}
