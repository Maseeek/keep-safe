/**
 * Pluggable WebRTC signaling & DataChannel session interface for low-latency
 * streaming and input, with automatic fallback to WebSocket when unavailable.
 */
export interface RtcPeer {
  acceptOffer(sdp: string): Promise<string>;
  addIceCandidate(candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }): Promise<void>;
  sendBinary(payload: Buffer): boolean;
  sendText(payload: string): boolean;
  readonly ready: boolean;
  close(): void;
}

export interface RtcPeerCallbacks {
  onIceCandidate: (candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }) => void;
  onMessage: (raw: string | Buffer) => void;
  onClose: () => void;
}

export type RtcPeerFactory = (callbacks: RtcPeerCallbacks) => Promise<RtcPeer>;

export const MAX_RTC_SDP_BYTES = 64_000;
export const MAX_RTC_ICE_BYTES = 4_096;

export function validRtcSdp(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 20 && value.length <= MAX_RTC_SDP_BYTES && value.includes('v=0');
}

export function validRtcCandidate(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_RTC_ICE_BYTES;
}
