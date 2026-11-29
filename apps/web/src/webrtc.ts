/**
 * Browser-side WebRTC DataChannel transport client with automatic timeout and
 * clean fallback to WebSocket on restrictive NATs or bridges without WebRTC.
 */
export interface WebRtcClientOptions {
  requestId: string;
  sendSignal: (message: { type: 'rtc-offer'; requestId: string; sdp: string } | { type: 'rtc-ice'; requestId: string; candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | { type: 'rtc-close'; requestId: string }) => void;
  onBinaryMessage: (data: ArrayBuffer) => void;
  onTextMessage: (data: string) => void;
  onStateChange?: (connected: boolean) => void;
  connectTimeoutMs?: number;
}

export interface WebRtcClient {
  start(): Promise<boolean>;
  handleAnswer(sdp: string): Promise<void>;
  handleIce(candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }): Promise<void>;
  send(payload: string | ArrayBuffer): boolean;
  readonly active: boolean;
  close(): void;
}

export function createWebRtcClient(options: WebRtcClientOptions): WebRtcClient {
  let pc: RTCPeerConnection | null = null;
  let channel: RTCDataChannel | null = null;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const isActive = () => !closed && channel?.readyState === 'open';

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    options.onStateChange?.(false);
    try { channel?.close(); } catch { /* Already closed. */ }
    try { pc?.close(); } catch { /* Already closed. */ }
    channel = null;
    pc = null;
    options.sendSignal({ type: 'rtc-close', requestId: options.requestId });
  };

  return {
    get active() { return isActive(); },
    async start() {
      if (closed || typeof RTCPeerConnection === 'undefined') return false;
      try {
        pc = new RTCPeerConnection({ iceServers: [] });
        channel = pc.createDataChannel('keep-safe', { ordered: true });
        channel.binaryType = 'arraybuffer';
        channel.onopen = () => {
          clearTimeout(timer);
          if (!closed) options.onStateChange?.(true);
        };
        channel.onclose = () => {
          if (!closed) options.onStateChange?.(false);
        };
        channel.onmessage = event => {
          if (closed) return;
          if (typeof event.data === 'string') options.onTextMessage(event.data);
          else if (event.data instanceof ArrayBuffer) options.onBinaryMessage(event.data);
        };
        pc.onicecandidate = event => {
          if (closed || !event.candidate) return;
          options.sendSignal({
            type: 'rtc-ice',
            requestId: options.requestId,
            candidate: event.candidate.candidate,
            sdpMid: event.candidate.sdpMid,
            sdpMLineIndex: event.candidate.sdpMLineIndex,
          });
        };
        pc.onconnectionstatechange = () => {
          if (closed || !pc) return;
          if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) {
            options.onStateChange?.(false);
          }
        };
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (!offer.sdp) { close(); return false; }
        options.sendSignal({ type: 'rtc-offer', requestId: options.requestId, sdp: offer.sdp });
        timer = setTimeout(() => {
          if (!isActive()) close();
        }, options.connectTimeoutMs ?? 4000);
        return true;
      } catch {
        close();
        return false;
      }
    },
    async handleAnswer(sdp: string) {
      if (closed || !pc) return;
      try {
        await pc.setRemoteDescription({ type: 'answer', sdp });
      } catch {
        close();
      }
    },
    async handleIce(candidate) {
      if (closed || !pc) return;
      try {
        await pc.addIceCandidate(candidate);
      } catch { /* Ignore stale ICE candidate. */ }
    },
    send(payload) {
      if (!isActive() || !channel) return false;
      try {
        if (typeof payload === 'string') channel.send(payload);
        else channel.send(payload);
        return true;
      } catch {
        return false;
      }
    },
    close,
  };
}
