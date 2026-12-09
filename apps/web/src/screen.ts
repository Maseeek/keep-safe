import { FRAME_HEADER_LIMIT, type FrameHeader } from "../../../packages/shared/src/protocol";

export interface VideoChunk {
  data: Uint8Array;
  key: boolean;
  avcC?: string;
  codedWidth?: number;
  codedHeight?: number;
}

export interface VideoPaint {
  frame: VideoFrame;
  cropWidth: number;
  cropHeight: number;
}

export interface ScreenOptions {
  onVideoError?: () => void;
}

/** The newest image or decoded video frame of the remote page. It lives outside
 * React state so a 60fps stream never re-renders the app. Images and video
 * frames stay in memory only and are released the moment the view is cleared. */
export interface Screen {
  /** Shows an image once it has decoded. `onShown` runs when it is on screen,
   * or when it was skipped for a newer image or failed to decode, so a caller
   * waiting on it is never left waiting. */
  show(image: string | Blob, onShown?: () => void): void;
  /** Decodes and paints an H.264 AVCC access unit via WebCodecs VideoDecoder. */
  showVideo(chunk: VideoChunk, onShown?: () => void): void;
  clear(): void;
  current(): string | null;
  subscribe(listener: (source: string | null) => void): () => void;
  subscribeVideo(listener: (paint: VideoPaint | null) => void): () => void;
}

interface Pending { source: string; owned: boolean; videoSeq: number; onShown?: () => void; decoder?: HTMLImageElement }
interface PendingVideo { onShown?: () => void; cropWidth?: number; cropHeight?: number; gen: number }

/** Decodes off the page, so the visible image swaps to an already decoded
 * picture instead of decoding while it is shown. */
function decode(item: Pending): Promise<void> {
  const image = new Image();
  image.decoding = "async";
  item.decoder = image;
  image.src = item.source;
  if (typeof image.decode === "function") return image.decode();
  return new Promise((resolve, reject) => {
    if (image.complete && image.naturalWidth) { resolve(); return; }
    image.onload = () => resolve();
    image.onerror = () => reject(new Error("The image did not decode."));
  });
}

function decodeBase64Bytes(value: string): Uint8Array | null {
  try {
    const binary = atob(value);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function avcCodecString(avcC: Uint8Array): string | null {
  if (avcC.length < 7 || avcC[0] !== 1) return null;
  const hex = (b: number) => b.toString(16).padStart(2, "0");
  return `avc1.${hex(avcC[1])}${hex(avcC[2])}${hex(avcC[3])}`;
}

export function createScreen(options?: ScreenOptions): Screen {
  let source: string | null = null;
  let owned = false;
  /** Keeps the shown picture's decoded copy alive while it is on screen. */
  let shownDecoder: HTMLImageElement | undefined;
  const listeners = new Set<(source: string | null) => void>();
  const videoListeners = new Set<(paint: VideoPaint | null) => void>();
  /** The image decoding now, and the newest one waiting behind it. A decode
   * in progress is never abandoned: on a busy phone a stream of replacements
   * would otherwise never finish one and the view would freeze. */
  let decoding: Pending | null = null;
  let queued: Pending | null = null;
  let generation = 0;
  let videoSeq = 0;
  const canDecode = typeof Image === "function";

  // Hardware-accelerated WebCodecs H.264 decoder state.
  let videoDecoder: VideoDecoder | null = null;
  let currentAvcC: string | null = null;
  let currentCodec: string | null = null;
  let currentDesc: Uint8Array | null = null;
  let waitingForKey = true;
  let videoTimestamp = 0;
  const pendingVideo = new Map<number, PendingVideo>();
  let retainedVideo: VideoPaint | null = null;

  const safeCall = (fn?: () => void) => {
    try { fn?.(); } catch { /* A caller's acknowledgement never breaks the view. */ }
  };
  const drainPendingVideo = () => {
    const callbacks = [...pendingVideo.values()];
    pendingVideo.clear();
    for (const item of callbacks) safeCall(item.onShown);
  };
  const releaseRetainedVideo = () => {
    if (!retainedVideo) return;
    try { retainedVideo.frame.close(); } catch { /* Already closed. */ }
    retainedVideo = null;
  };
  const closeVideoDecoder = () => {
    const active = videoDecoder;
    videoDecoder = null;
    currentAvcC = null;
    currentCodec = null;
    currentDesc = null;
    waitingForKey = true;
    if (active) {
      try { if (active.state !== "closed") active.close(); } catch { /* Already closed. */ }
    }
    drainPendingVideo();
  };
  const hideVideoLayer = () => {
    releaseRetainedVideo();
    for (const listener of videoListeners) listener(null);
  };
  const handleVideoError = () => {
    closeVideoDecoder();
    safeCall(options?.onVideoError);
  };

  const settle = (item: Pending) => {
    item.decoder = undefined;
    safeCall(item.onShown);
  };
  const discard = (item: Pending) => {
    if (item.owned) URL.revokeObjectURL(item.source);
    settle(item);
  };
  const replace = (next: string | null, blob: boolean) => {
    const previous = owned ? source : null;
    source = next; owned = blob;
    for (const listener of listeners) listener(source);
    // An image already on screen stays there until the next one has loaded.
    if (previous) URL.revokeObjectURL(previous);
  };
  const publish = (item: Pending) => {
    // If a newer H.264 video frame arrived while this still was decoding, keep
    // the live video visible instead of flashing a stale still on top.
    if (item.videoSeq < videoSeq) { discard(item); return; }
    replace(item.source, item.owned);
    shownDecoder = item.decoder;
    hideVideoLayer();
    settle(item);
  };
  const start = (item: Pending) => {
    decoding = item;
    const started = generation;
    const advance = () => {
      if (started !== generation) return;
      decoding = null;
      const next = queued; queued = null;
      if (next) start(next);
    };
    decode(item).then(() => true, () => false).then(ok => {
      if (started !== generation) { discard(item); return; }
      if (!ok) { discard(item); advance(); return; }
      // Shown as soon as it decodes: the browser paints it on its next frame
      // without waiting on timers. The newest finished image is shown even
      // when a newer one is waiting, so a fast stream still moves on a slow phone.
      publish(item);
      advance();
    }, () => { discard(item); advance(); });
  };

  const ensureDecoder = (avcC: string): boolean => {
    if (typeof VideoDecoder !== "function" || typeof EncodedVideoChunk !== "function") return false;
    const desc = decodeBase64Bytes(avcC);
    if (!desc) return false;
    const codec = avcCodecString(desc);
    if (!codec) return false;
    const needsCreate = !videoDecoder || videoDecoder.state === "closed";
    if (!needsCreate && currentAvcC === avcC && videoDecoder!.state === "configured") return true;
    try {
      if (needsCreate) {
        videoDecoder = new VideoDecoder({
          output(frame) {
            const ts = frame.timestamp;
            // Release any earlier pending callbacks if the decoder skipped a frame.
            let matched: PendingVideo | undefined;
            for (const [key, item] of pendingVideo) {
              if (key < ts) { pendingVideo.delete(key); safeCall(item.onShown); }
              else if (key === ts) { matched = item; pendingVideo.delete(key); break; }
            }
            if (matched && matched.gen !== generation) {
              try { frame.close(); } catch { /* Already closed. */ }
              safeCall(matched.onShown);
              return;
            }
            const cropWidth = matched?.cropWidth && matched.cropWidth > 0 && matched.cropWidth <= frame.displayWidth
              ? matched.cropWidth : frame.displayWidth;
            const cropHeight = matched?.cropHeight && matched.cropHeight > 0 && matched.cropHeight <= frame.displayHeight
              ? matched.cropHeight : frame.displayHeight;
            if (videoListeners.size > 0) {
              try {
                const paint: VideoPaint = { frame, cropWidth, cropHeight };
                for (const listener of videoListeners) listener(paint);
              } finally {
                try { frame.close(); } catch { /* Already closed. */ }
              }
            } else {
              releaseRetainedVideo();
              retainedVideo = { frame, cropWidth, cropHeight };
            }
            safeCall(matched?.onShown);
          },
          error() {
            handleVideoError();
          },
        });
      }
      videoDecoder!.configure({ codec, description: desc, optimizeForLatency: true });
      currentAvcC = avcC;
      currentCodec = codec;
      currentDesc = desc;
      return true;
    } catch {
      handleVideoError();
      return false;
    }
  };

  return {
    show(image, onShown) {
      const item: Pending = typeof image === "string"
        ? { source: image, owned: false, videoSeq, onShown }
        : { source: URL.createObjectURL(image), owned: true, videoSeq, onShown };
      if (!canDecode) { publish(item); return; }
      if (decoding) { if (queued) discard(queued); queued = item; return; }
      start(item);
    },
    showVideo(chunk, onShown) {
      if (typeof VideoDecoder !== "function" || typeof EncodedVideoChunk !== "function") {
        safeCall(onShown);
        safeCall(options?.onVideoError);
        return;
      }
      if (chunk.key) {
        if (chunk.avcC) {
          if (!ensureDecoder(chunk.avcC)) { safeCall(onShown); return; }
        } else if (!videoDecoder || videoDecoder.state !== "configured") {
          safeCall(onShown);
          safeCall(options?.onVideoError);
          return;
        }
        // Shed stale backlog if a slow phone decoder queued too many frames.
        if (videoDecoder && videoDecoder.decodeQueueSize > 8 && currentCodec && currentDesc) {
          try {
            videoDecoder.reset();
            drainPendingVideo();
            videoDecoder.configure({ codec: currentCodec, description: currentDesc, optimizeForLatency: true });
          } catch {
            handleVideoError();
            safeCall(onShown);
            return;
          }
        }
        waitingForKey = false;
      } else if (waitingForKey || !videoDecoder || videoDecoder.state !== "configured") {
        safeCall(onShown);
        return;
      }
      ++videoSeq;
      const ts = (videoTimestamp += 16_667);
      const entry: PendingVideo = { onShown, cropWidth: chunk.codedWidth, cropHeight: chunk.codedHeight, gen: generation };
      pendingVideo.set(ts, entry);
      try {
        videoDecoder!.decode(new EncodedVideoChunk({
          type: chunk.key ? "key" : "delta",
          timestamp: ts,
          data: chunk.data,
        }));
      } catch {
        pendingVideo.delete(ts);
        handleVideoError();
        safeCall(onShown);
      }
    },
    clear() {
      generation++;
      videoSeq++;
      const waiting = queued; queued = null; decoding = null;
      if (waiting) discard(waiting);
      shownDecoder = undefined;
      closeVideoDecoder();
      hideVideoLayer();
      if (source !== null) replace(null, false);
    },
    current: () => source,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    subscribeVideo(listener) {
      videoListeners.add(listener);
      if (retainedVideo) {
        const pending = retainedVideo;
        retainedVideo = null;
        try { listener(pending); } finally { try { pending.frame.close(); } catch { /* Already closed. */ } }
      }
      return () => { videoListeners.delete(listener); };
    },
  };
}

const headerDecoder = new TextDecoder();
let webpProbed = false;
let webpSupported = false;
let h264Probed = false;
let h264Supported = false;
let h264ProbePromise: Promise<boolean> | null = null;

/** Checks actual WebP decoding support (synchronous via canvas where available,
 * with an async Image probe fallback for WebKit/iOS Safari which decodes WebP
 * natively even though canvas.toDataURL does not encode it). */
export function probeWebpSupport(): void {
  if (webpProbed) return;
  webpProbed = true;
  if (typeof document !== "undefined") {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      if (canvas.toDataURL("image/webp").startsWith("data:image/webp")) {
        webpSupported = true;
        return;
      }
    } catch { /* Fall through to Image decode probe. */ }
  }
  if (typeof Image !== "function") return;
  const probe = new Image();
  probe.onload = () => { webpSupported = probe.width > 0 && probe.height > 0; };
  probe.onerror = () => { webpSupported = false; };
  probe.src = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
}

export function supportsWebp(): boolean {
  if (!webpProbed && (typeof Image === "function" || typeof document !== "undefined")) {
    probeWebpSupport();
  }
  return webpSupported;
}

/** Checks hardware/native WebCodecs H.264 decoding support (available in SecureContext on
 * modern iOS Safari 16.4+, Android Chrome, Desktop Chrome, Edge, and Firefox). */
export function probeH264Support(): Promise<boolean> {
  if (h264ProbePromise) return h264ProbePromise;
  h264Probed = true;
  if (typeof VideoDecoder !== "function" || typeof EncodedVideoChunk !== "function" || typeof VideoDecoder.isConfigSupported !== "function") {
    h264Supported = false;
    h264ProbePromise = Promise.resolve(false);
    return h264ProbePromise;
  }
  h264ProbePromise = VideoDecoder.isConfigSupported({ codec: "avc1.42c01f", optimizeForLatency: true })
    .then(result => { h264Supported = result?.supported === true; return h264Supported; })
    .catch(() => { h264Supported = false; return false; });
  return h264ProbePromise;
}

export function supportsH264(): boolean {
  if (!h264Probed && typeof VideoDecoder === "function") {
    void probeH264Support();
  }
  return h264Supported;
}

export type BinaryMedia =
  | { kind: "image"; header: FrameHeader; image: Blob }
  | { kind: "video"; header: FrameHeader; data: Uint8Array };

/** Splits a binary frame into its JSON header and either an encoded image Blob or raw H.264 bytes. */
export function readBinaryMedia(data: unknown): BinaryMedia | null {
  if (!(data instanceof ArrayBuffer) || data.byteLength < 6) return null;
  const length = new DataView(data).getUint32(0);
  if (length < 2 || length > FRAME_HEADER_LIMIT || 4 + length >= data.byteLength) return null;
  try {
    const header = JSON.parse(headerDecoder.decode(new Uint8Array(data, 4, length))) as FrameHeader | null;
    if (!header || header.type !== "frame" || typeof header.requestId !== "string" || typeof header.url !== "string" ||
      !Number.isFinite(header.width) || !Number.isFinite(header.height) || header.width <= 0 || header.height <= 0) return null;
    const payload = new Uint8Array(data, 4 + length);
    if (header.mime === "video/h264") {
      return { kind: "video", header, data: payload };
    }
    const type = header.mime === "image/webp" ? "image/webp" : "image/jpeg";
    return { kind: "image", header, image: new Blob([payload], { type }) };
  } catch { return null; }
}

/** Splits a binary image frame into what it says about itself and its encoded image. */
export function readBinaryFrame(data: unknown): { header: FrameHeader; image: Blob } | null {
  const media = readBinaryMedia(data);
  return media?.kind === "image" ? { header: media.header, image: media.image } : null;
}
