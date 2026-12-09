import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

export interface H264EncodedFrame {
  data: Buffer;
  key: boolean;
  /** Base64 AVCDecoderConfigurationRecord (`avcC`), present on keyframes. */
  avcC?: string;
  /** Unpadded display width/height of the encoded frame (handles odd dimensions cleanly). */
  codedWidth: number;
  codedHeight: number;
}

export interface JpegToH264Encoder {
  /** Encodes one JPEG into one (or on startup with older/newer demuxers, ordered) H.264 access unit(s). */
  encode(jpeg: Buffer): Promise<H264EncodedFrame[] | undefined>;
  setQuality(mode: 'high' | 'compact'): void;
  requestKeyframe(): void;
  close(): void;
}

export interface X11H264Capture {
  pause(): void;
  resume(): void;
  close(): void;
}

const runnable = async (path: string) => {
  try { await access(path, constants.X_OK); return true; } catch { return false; }
};

async function which(name: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  for (const dir of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(dir, name);
    if (await runnable(candidate)) return candidate;
  }
  return undefined;
}

function probeLibx264(ffmpeg: string): Promise<boolean> {
  return new Promise(resolve => {
    const child = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-encoders'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let output = '';
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done(false); }, 3000);
    timer.unref();
    child.stdout?.on('data', (chunk: Buffer) => {
      if (output.length < 256_000) output += chunk.toString('utf8');
    });
    child.once('error', () => done(false));
    child.once('close', code => done(code === 0 && /\blibx264\b/.test(output)));
  });
}

let cachedDefaultEncoder: Promise<string | undefined> | undefined;

/** Finds an `ffmpeg` binary with `libx264` support for low-latency H.264 video streaming.
 * Set `KEEP_SAFE_H264=off` to disable H.264 and force JPEG/WebP fallback. */
export async function findH264Encoder(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (env.KEEP_SAFE_H264 === 'off') return undefined;
  const useDefaultCache = env === process.env && !env.KEEP_SAFE_FFMPEG;
  const detect = async () => {
    const explicit = env.KEEP_SAFE_FFMPEG;
    const ffmpeg = explicit && await runnable(explicit) ? explicit : await which('ffmpeg', env);
    if (!ffmpeg) return undefined;
    if (!useDefaultCache && cachedDefaultEncoder && await cachedDefaultEncoder === ffmpeg) return ffmpeg;
    return (await probeLibx264(ffmpeg)) ? ffmpeg : undefined;
  };
  if (useDefaultCache) {
    cachedDefaultEncoder ??= detect();
    return cachedDefaultEncoder;
  }
  return detect();
}

/** Reads exact pixel width and height from a JPEG buffer's SOF marker in O(1) header scan. */
export function parseJpegDimensions(jpeg: Buffer): { width: number; height: number } | undefined {
  if (jpeg.length < 11 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 3 < jpeg.length) {
    if (jpeg[offset] !== 0xff) return undefined;
    while (offset < jpeg.length && jpeg[offset] === 0xff) offset++;
    if (offset >= jpeg.length) return undefined;
    const marker = jpeg[offset++];
    // Standalone markers (RST0..RST7, SOI, EOI, TEM) carry no length field.
    if (marker === 0xd9 || marker === 0xda) return undefined;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 1 >= jpeg.length) return undefined;
    const segmentLength = jpeg.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > jpeg.length) return undefined;
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof = (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segmentLength >= 7 && offset + 7 <= jpeg.length) {
      const height = jpeg.readUInt16BE(offset + 3);
      const width = jpeg.readUInt16BE(offset + 5);
      if (width > 0 && height > 0) return { width, height };
      return undefined;
    }
    offset += segmentLength;
  }
  return undefined;
}

/** Streaming FLV AVC demuxer: extracts `avcC` decoder config and AVCC length-prefixed
 * NAL access units immediately on the final byte of each tag with zero frame lookahead. */
export function createFlvAvcParser(
  onConfig: (avcC: Buffer) => void,
  onFrame: (frame: { data: Buffer; key: boolean; ptsMs: number }) => void,
) {
  let buffer: Buffer = Buffer.alloc(0);
  let offset = 0;
  let headerRead = false;

  return {
    push(chunk: Buffer) {
      if (!chunk.length) return;
      const remaining = buffer.length - offset;
      if (remaining === 0) {
        buffer = chunk;
        offset = 0;
      } else {
        buffer = Buffer.concat([buffer.subarray(offset), chunk]);
        offset = 0;
      }
      if (!headerRead) {
        if (buffer.length - offset < 13) return; // 9-byte FLV header + 4-byte PreviousTagSize0
        offset += 13;
        headerRead = true;
      }
      while (buffer.length - offset >= 11) {
        const tagType = buffer[offset];
        const dataSize = (buffer[offset + 1] << 16) | (buffer[offset + 2] << 8) | buffer[offset + 3];
        const total = 11 + dataSize + 4; // 11-byte header + payload + 4-byte PreviousTagSize
        if (buffer.length - offset < total) return;
        if (tagType === 9 && dataSize >= 5) {
          const ptsMs = ((buffer[offset + 7] << 24) | (buffer[offset + 4] << 16) | (buffer[offset + 5] << 8) | buffer[offset + 6]) >>> 0;
          const payloadStart = offset + 11;
          const header0 = buffer[payloadStart];
          const frameType = (header0 >> 4) & 0x0f;
          const codecId = header0 & 0x0f;
          const avcPacketType = buffer[payloadStart + 1];
          if (codecId === 7) {
            if (avcPacketType === 0) {
              onConfig(Buffer.from(buffer.subarray(payloadStart + 5, payloadStart + dataSize)));
            } else if (avcPacketType === 1) {
              onFrame({
                data: Buffer.from(buffer.subarray(payloadStart + 5, payloadStart + dataSize)),
                key: frameType === 1,
                ptsMs,
              });
            }
          }
        }
        offset += total;
      }
      if (offset === buffer.length) {
        buffer = Buffer.alloc(0);
        offset = 0;
      }
    },
  };
}

function ebmlVint(value: number, width: number): Buffer {
  const out = Buffer.alloc(width);
  let v = value;
  for (let i = width - 1; i >= 0; i--) { out[i] = v & 0xff; v = Math.floor(v / 256); }
  out[0] |= 1 << (8 - width);
  return out;
}

function ebmlElem(id: readonly number[], data: Buffer): Buffer {
  const len = data.length;
  const width = len < 0x7f ? 1 : len < 0x3fff ? 2 : len < 0x1fffff ? 3 : 4;
  return Buffer.concat([Buffer.from(id), ebmlVint(len, width), data]);
}

function ebmlUint(id: readonly number[], value: number): Buffer {
  const bytes: number[] = [];
  let v = value;
  do { bytes.unshift(v & 0xff); v = Math.floor(v / 256); } while (v > 0);
  return ebmlElem(id, Buffer.from(bytes));
}

/** Minimal Matroska (`V_MJPEG`) stream muxer with exact-size Clusters so `ffmpeg`
 * decodes and emits every frame immediately without waiting for the next frame's header. */
export function createMkvJpegMuxer() {
  return {
    header(width: number, height: number): Buffer {
      const ebml = ebmlElem([0x1a, 0x45, 0xdf, 0xa3], Buffer.concat([
        ebmlUint([0x42, 0x86], 1),
        ebmlUint([0x42, 0xf7], 1),
        ebmlUint([0x42, 0xf2], 4),
        ebmlUint([0x42, 0xf3], 8),
        ebmlElem([0x42, 0x82], Buffer.from('matroska')),
        ebmlUint([0x42, 0x87], 4),
        ebmlUint([0x42, 0x85], 2),
      ]));
      const info = ebmlElem([0x15, 0x49, 0xa9, 0x66], ebmlUint([0x2a, 0xd7, 0xb1], 1_000_000));
      const video = ebmlElem([0xe0], Buffer.concat([
        ebmlUint([0xb0], width),
        ebmlUint([0xba], height),
      ]));
      const trackEntry = ebmlElem([0xae], Buffer.concat([
        ebmlUint([0xd7], 1),
        ebmlUint([0x73, 0xc5], 1),
        ebmlUint([0x83], 1),
        ebmlElem([0x86], Buffer.from('V_MJPEG')),
        video,
      ]));
      const tracks = ebmlElem([0x16, 0x54, 0xae, 0x6b], trackEntry);
      const segmentUnknown = Buffer.from([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
      return Buffer.concat([ebml, segmentUnknown, info, tracks]);
    },
    clusterFrame(ptsMs: number, jpeg: Buffer): Buffer {
      const ts = ebmlUint([0xe7], ptsMs);
      const sb = Buffer.allocUnsafe(4 + jpeg.length);
      sb[0] = 0x81; // track 1 vint
      sb.writeInt16BE(0, 1); // relative timecode 0
      sb[3] = 0x80; // keyframe
      jpeg.copy(sb, 4);
      return ebmlElem([0x1f, 0x43, 0xb6, 0x75], Buffer.concat([ts, ebmlElem([0xa3], sb)]));
    },
  };
}

function targetDimensions(srcWidth: number, srcHeight: number, maxWidth: number) {
  let displayWidth = srcWidth;
  let displayHeight = srcHeight;
  let needsScale = false;
  if (srcWidth > maxWidth) {
    needsScale = true;
    displayWidth = maxWidth - (maxWidth & 1);
    displayHeight = Math.max(2, Math.round((srcHeight * displayWidth) / srcWidth));
    displayHeight = displayHeight - (displayHeight & 1) || 2;
  }
  const encodedWidth = displayWidth + (displayWidth & 1);
  const encodedHeight = displayHeight + (displayHeight & 1);
  return { displayWidth, displayHeight, encodedWidth, encodedHeight, needsScale };
}

function buildVideoFilter(dims: ReturnType<typeof targetDimensions>, dedupe: boolean): string | undefined {
  const filters: string[] = [];
  if (dims.needsScale) filters.push(`scale=${dims.displayWidth}:${dims.displayHeight}`);
  if (dims.encodedWidth !== dims.displayWidth || dims.encodedHeight !== dims.displayHeight) {
    filters.push(`pad=${dims.encodedWidth}:${dims.encodedHeight}:0:0:black`);
  }
  if (dedupe) filters.push('mpdecimate=hi=16:lo=16:frac=1:max=0');
  return filters.length ? filters.join(',') : undefined;
}

/** Persistent, zero-lookahead JPEG -> H.264 (AVCC) live encoder backed by `ffmpeg` + `libx264`.
 * Pure in-memory stdio pipes — never writes frames to disk. */
export function createJpegToH264Encoder(options: { ffmpeg: string; quality?: 'high' | 'compact' }): JpegToH264Encoder {
  const muxer = createMkvJpegMuxer();
  let desiredQuality: 'high' | 'compact' = options.quality ?? 'high';
  let closed = false;
  let forceRestart = false;

  interface Running {
    child: ChildProcess;
    srcWidth: number;
    srcHeight: number;
    displayWidth: number;
    displayHeight: number;
    quality: 'high' | 'compact';
    avcC?: string;
    ptsMs: number;
    startedAt: number;
    exited: boolean;
    pending: Array<{ expectedPts: number; frames: H264EncodedFrame[]; resolve: (frames: H264EncodedFrame[] | undefined) => void }>;
  }
  let running: Running | undefined;

  const stopRunning = () => {
    const current = running;
    running = undefined;
    if (!current) return;
    current.exited = true;
    const waiters = current.pending.splice(0);
    for (const waiter of waiters) waiter.resolve(undefined);
    try { current.child.stdin?.end(); } catch { /* Already closed. */ }
    try { current.child.kill('SIGKILL'); } catch { /* Already exited. */ }
  };

  const spawnFor = (srcWidth: number, srcHeight: number, quality: 'high' | 'compact'): Running => {
    stopRunning();
    const maxWidth = quality === 'compact' ? 640 : 1280;
    const crf = quality === 'compact' ? 32 : 27;
    const vbv = quality === 'compact' ? 'vbv-maxrate=1200:vbv-bufsize=600' : 'vbv-maxrate=3500:vbv-bufsize=1750';
    const dims = targetDimensions(srcWidth, srcHeight, maxWidth);
    const vf = buildVideoFilter(dims, false);
    const args = [
      '-loglevel', 'error', '-nostdin',
      '-fflags', '+nobuffer+flush_packets', '-flags', 'low_delay',
      '-probesize', '32', '-analyzeduration', '0',
      '-threads', '1',
      '-f', 'matroska', '-i', 'pipe:0',
      '-fps_mode', 'passthrough',
      ...(vf ? ['-vf', vf] : []),
      '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
      '-profile:v', 'baseline', '-pix_fmt', 'yuv420p',
      '-crf', String(crf), '-g', '240', '-bf', '0',
      '-x264-params', `sliced-threads=1:rc-lookahead=0:sync-lookahead=0:threads=2:${vbv}`,
      '-muxdelay', '0', '-muxpreload', '0', '-max_interleave_delta', '0',
      '-flush_packets', '1', '-f', 'flv', 'pipe:1',
    ];
    const child = spawn(options.ffmpeg, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    const state: Running = {
      child,
      srcWidth,
      srcHeight,
      displayWidth: dims.displayWidth,
      displayHeight: dims.displayHeight,
      quality,
      ptsMs: 0,
      startedAt: Date.now(),
      exited: false,
      pending: [],
    };
    const parser = createFlvAvcParser(
      avcC => { state.avcC = avcC.toString('base64'); },
      ({ data, key, ptsMs }) => {
        const waiter = state.pending[0];
        if (!waiter) return;
        waiter.frames.push({
          data,
          key,
          ...(key && state.avcC ? { avcC: state.avcC } : {}),
          codedWidth: state.displayWidth,
          codedHeight: state.displayHeight,
        });
        if (ptsMs >= waiter.expectedPts) {
          state.pending.shift();
          waiter.resolve(waiter.frames);
        }
      },
    );
    child.stdout?.on('data', (chunk: Buffer) => parser.push(chunk));
    const onDone = () => {
      state.exited = true;
      if (running === state) running = undefined;
      for (const waiter of state.pending.splice(0)) waiter.resolve(undefined);
    };
    child.once('error', onDone);
    child.once('close', onDone);
    child.stdin?.on('error', onDone);
    child.stdin?.write(muxer.header(srcWidth, srcHeight));
    running = state;
    return state;
  };

  return {
    async encode(jpeg: Buffer): Promise<H264EncodedFrame[] | undefined> {
      if (closed) return undefined;
      const dims = parseJpegDimensions(jpeg);
      if (!dims) return undefined;
      const needsSpawn = !running || running.exited || forceRestart ||
        running.srcWidth !== dims.width || running.srcHeight !== dims.height ||
        running.quality !== desiredQuality;
      forceRestart = false;
      const state = needsSpawn ? spawnFor(dims.width, dims.height, desiredQuality) : running!;
      if (state.exited || !state.child.stdin?.writable) return undefined;

      const expectedPts = needsSpawn ? 1 : Math.max(state.ptsMs + 1, Date.now() - state.startedAt);
      state.ptsMs = expectedPts;

      return new Promise<H264EncodedFrame[] | undefined>(resolve => {
        let settled = false;
        const finish = (result: H264EncodedFrame[] | undefined) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        };
        const waiter = { expectedPts, frames: [] as H264EncodedFrame[], resolve: finish };
        const timer = setTimeout(() => {
          const idx = state.pending.indexOf(waiter);
          if (idx >= 0) state.pending.splice(idx, 1);
          if (running === state) stopRunning();
          finish(undefined);
        }, 2000);
        timer.unref();
        state.pending.push(waiter);
        try {
          if (needsSpawn) {
            // Prime Matroska stream-info probe at pts=0, then feed the live frame at pts=1
            // so libx264 immediately emits avcC + IDR keyframe without waiting for frame #2.
            state.child.stdin!.write(Buffer.concat([
              muxer.clusterFrame(0, jpeg),
              muxer.clusterFrame(1, jpeg),
            ]));
          } else {
            state.child.stdin!.write(muxer.clusterFrame(expectedPts, jpeg));
          }
        } catch {
          const idx = state.pending.indexOf(waiter);
          if (idx >= 0) state.pending.splice(idx, 1);
          if (running === state) stopRunning();
          finish(undefined);
        }
      });
    },
    setQuality(mode) {
      desiredQuality = mode;
    },
    requestKeyframe() {
      forceRestart = true;
    },
    close() {
      closed = true;
      stopRunning();
    },
  };
}

/** Direct X11 (`x11grab` via XShm) -> H.264 (AVCC) 60fps capture for desktop Chrome sign-in.
 * Eliminates the intermediate MJPEG encode/decode step and drops unchanged frames via `mpdecimate`. */
export function spawnX11H264Capture(options: {
  ffmpeg: string;
  display: string;
  env: NodeJS.ProcessEnv;
  pixels: { width: number; height: number };
  quality?: 'high' | 'compact';
  onFrame: (frame: H264EncodedFrame) => void;
  onExit?: () => void;
}): X11H264Capture {
  const maxWidth = options.quality === 'compact' ? 640 : 1200;
  const crf = options.quality === 'compact' ? 32 : 27;
  const vbv = options.quality === 'compact' ? 'vbv-maxrate=1200:vbv-bufsize=600' : 'vbv-maxrate=3500:vbv-bufsize=1750';
  const dims = targetDimensions(options.pixels.width, options.pixels.height, maxWidth);
  const vf = buildVideoFilter(dims, true);
  const child = spawn(options.ffmpeg, [
    '-loglevel', 'error', '-nostdin',
    '-fflags', '+nobuffer+flush_packets', '-flags', 'low_delay',
    '-f', 'x11grab', '-draw_mouse', '0', '-framerate', '60',
    '-video_size', `${options.pixels.width}x${options.pixels.height}`, '-i', options.display,
    ...(vf ? ['-vf', vf] : []),
    '-fps_mode', 'vfr',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-profile:v', 'baseline', '-pix_fmt', 'yuv420p',
    '-crf', String(crf), '-g', '120', '-bf', '0',
    '-x264-params', `sliced-threads=1:rc-lookahead=0:sync-lookahead=0:threads=2:${vbv}`,
    '-muxdelay', '0', '-muxpreload', '0', '-max_interleave_delta', '0',
    '-flush_packets', '1', '-f', 'flv', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'ignore'], env: options.env });

  let closed = false;
  let avcC: string | undefined;
  const parser = createFlvAvcParser(
    cfg => { avcC = cfg.toString('base64'); },
    ({ data, key }) => {
      if (closed) return;
      options.onFrame({
        data,
        key,
        ...(key && avcC ? { avcC } : {}),
        codedWidth: dims.displayWidth,
        codedHeight: dims.displayHeight,
      });
    },
  );
  child.stdout?.on('data', (chunk: Buffer) => parser.push(chunk));
  const done = () => {
    if (closed) return;
    closed = true;
    options.onExit?.();
  };
  child.once('error', done);
  child.once('close', done);

  return {
    pause() { if (!closed) child.stdout?.pause(); },
    resume() { if (!closed) child.stdout?.resume(); },
    close() {
      if (closed) return;
      closed = true;
      try { child.kill('SIGKILL'); } catch { /* Already exited. */ }
    },
  };
}
