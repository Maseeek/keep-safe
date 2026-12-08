import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createScreen, readBinaryFrame, readBinaryMedia, type VideoPaint } from '../apps/web/src/screen';

/** A stand-in for the phone's image decoder: each decode finishes only when
 * the test says so, so ordering is exact. */
const decodes: Array<{ src: string; resolve(): void; reject(): void }> = [];
class FakeImage {
  decoding = 'auto';
  src = '';
  decode() { return new Promise<void>((resolve, reject) => { decodes.push({ src: this.src, resolve, reject }); }); }
}
const revoked: string[] = [];
let urls = 0;
const flush = async () => { for (let index = 0; index < 5; index++) await Promise.resolve(); };
/** Lets a decode finish. */
async function finish(index: number, ok = true) {
  const decode = decodes[index];
  if (ok) decode.resolve(); else decode.reject();
  await flush();
}

beforeEach(() => {
  // The screen must not depend on timers: a paused or hidden page has none.
  vi.useFakeTimers();
  decodes.length = 0; revoked.length = 0; urls = 0;
  vi.stubGlobal('Image', FakeImage);
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:frame-${++urls}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(url => { revoked.push(url); });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const jpeg = () => new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' });

describe('the phone screen', () => {
  it('shows an image only after it decodes, then reports it shown', async () => {
    const screen = createScreen();
    const seen: Array<string | null> = [];
    screen.subscribe(source => seen.push(source));
    const shown = vi.fn();
    screen.show(jpeg(), shown);
    expect(screen.current()).toBeNull();
    expect(seen).toEqual([]);
    expect(shown).not.toHaveBeenCalled();
    await finish(0);
    expect(seen).toEqual(['blob:frame-1']);
    expect(screen.current()).toBe('blob:frame-1');
    expect(shown).toHaveBeenCalledTimes(1);
  });

  it('never abandons a decode, keeps only the newest waiting image, and reports skipped ones', async () => {
    const screen = createScreen();
    const seen: Array<string | null> = [];
    screen.subscribe(source => seen.push(source));
    const first = vi.fn(); const second = vi.fn(); const third = vi.fn();
    screen.show(jpeg(), first);
    screen.show(jpeg(), second);
    screen.show(jpeg(), third);
    // One decode at a time. The second was replaced by the third while waiting.
    expect(decodes).toHaveLength(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(revoked).toEqual(['blob:frame-2']);
    await finish(0);
    expect(seen).toEqual(['blob:frame-1']);
    expect(first).toHaveBeenCalledTimes(1);
    // The newest image decodes next.
    expect(decodes.map(decode => decode.src)).toEqual(['blob:frame-1', 'blob:frame-3']);
    await finish(1);
    expect(seen).toEqual(['blob:frame-1', 'blob:frame-3']);
    expect(third).toHaveBeenCalledTimes(1);
    // The previous image is released only once its replacement is on screen.
    expect(revoked).toEqual(['blob:frame-2', 'blob:frame-1']);
  });

  it('keeps moving on a phone slower than the stream', async () => {
    const screen = createScreen();
    const seen: Array<string | null> = [];
    screen.subscribe(source => seen.push(source));
    screen.show(jpeg());
    for (let round = 0; round < 4; round++) {
      screen.show(jpeg()); screen.show(jpeg());
      await finish(round);
    }
    // Every finished decode reached the screen even though newer images kept arriving.
    expect(seen).toHaveLength(4);
  });

  it('skips an image that fails to decode and still reports it, then carries on', async () => {
    const screen = createScreen();
    const seen: Array<string | null> = [];
    screen.subscribe(source => seen.push(source));
    const broken = vi.fn(); const good = vi.fn();
    screen.show(jpeg(), broken);
    screen.show(jpeg(), good);
    await finish(0, false);
    expect(broken).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([]);
    expect(revoked).toContain('blob:frame-1');
    await finish(1);
    expect(seen).toEqual(['blob:frame-2']);
    expect(good).toHaveBeenCalledTimes(1);
  });

  it('drops pending images on clear and never shows them afterwards', async () => {
    const screen = createScreen();
    const seen: Array<string | null> = [];
    screen.subscribe(source => seen.push(source));
    screen.show(jpeg());
    await finish(0);
    const decodingNow = vi.fn(); const waiting = vi.fn();
    screen.show(jpeg(), decodingNow);
    screen.show(jpeg(), waiting);
    screen.clear();
    expect(seen).toEqual(['blob:frame-1', null]);
    expect(waiting).toHaveBeenCalledTimes(1);
    await finish(1);
    expect(seen).toEqual(['blob:frame-1', null]);
    expect(screen.current()).toBeNull();
    expect(decodingNow).toHaveBeenCalledTimes(1);
    expect(revoked).toEqual(expect.arrayContaining(['blob:frame-1', 'blob:frame-2', 'blob:frame-3']));
  });

  it('reads the acknowledgement number and image MIME type a frame carries', () => {
    const header = Buffer.from(JSON.stringify({ type: 'frame', requestId: 'r', url: 'https://example.com/', width: 390, height: 720, seq: 7 }));
    const length = Buffer.alloc(4); length.writeUInt32BE(header.length);
    const bytes = Buffer.concat([length, header, Buffer.from([0xff, 0xd8, 0xff, 0xd9])]);
    const frame = readBinaryFrame(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    expect(frame?.header.seq).toBe(7);
    expect(frame?.image.size).toBe(4);
    expect(frame?.image.type).toBe('image/jpeg');

    const webpHeader = Buffer.from(JSON.stringify({ type: 'frame', requestId: 'r', url: 'https://example.com/', width: 390, height: 844, seq: 8, mime: 'image/webp' }));
    const webpLen = Buffer.alloc(4); webpLen.writeUInt32BE(webpHeader.length);
    const webpBytes = Buffer.concat([webpLen, webpHeader, Buffer.from('RIFF0000WEBP')]);
    const webpFrame = readBinaryFrame(webpBytes.buffer.slice(webpBytes.byteOffset, webpBytes.byteOffset + webpBytes.byteLength));
    expect(webpFrame?.header.mime).toBe('image/webp');
    expect(webpFrame?.image.type).toBe('image/webp');

    const h264Header = Buffer.from(JSON.stringify({
      type: 'frame', requestId: 'r', url: 'https://example.com/', width: 390, height: 844,
      seq: 9, mime: 'video/h264', key: true, avcC: 'AQ==', codedWidth: 1170, codedHeight: 2532,
    }));
    const h264Len = Buffer.alloc(4); h264Len.writeUInt32BE(h264Header.length);
    const h264Bytes = Buffer.concat([h264Len, h264Header, Buffer.from([0, 0, 0, 2, 0x65, 0x88])]);
    const media = readBinaryMedia(h264Bytes.buffer.slice(h264Bytes.byteOffset, h264Bytes.byteOffset + h264Bytes.byteLength));
    expect(media?.kind).toBe('video');
    if (media?.kind === 'video') {
      expect(media.header.key).toBe(true);
      expect(media.header.avcC).toBe('AQ==');
      expect(media.header.codedWidth).toBe(1170);
      expect(media.header.codedHeight).toBe(2532);
      expect(Array.from(media.data)).toEqual([0, 0, 0, 2, 0x65, 0x88]);
    }
  });

  it('decodes H.264 chunks via WebCodecs, guards stale stills, closes VideoFrames, and recovers on decoder error', async () => {
    const validAvcC = Buffer.from([0x01, 0x42, 0xc0, 0x1f, 0xff, 0xe1, 0x00, 0x02, 0x67, 0x42]).toString('base64');
    const instances: Array<{
      configured: Array<{ codec: string; description?: BufferSource }>;
      decoded: Array<{ type: string; timestamp: number; data: Uint8Array }>;
      closed: boolean;
      emit(ts: number, w?: number, h?: number): { closed: boolean };
      fail(): void;
    }> = [];

    class FakeEncodedVideoChunk {
      type: string; timestamp: number; data: Uint8Array;
      constructor(init: { type: string; timestamp: number; data: Uint8Array }) {
        this.type = init.type; this.timestamp = init.timestamp; this.data = new Uint8Array(init.data);
      }
    }
    class FakeVideoDecoder {
      state: 'unconfigured' | 'configured' | 'closed' = 'unconfigured';
      decodeQueueSize = 0;
      private readonly onOut: (frame: VideoFrame) => void;
      private readonly onErr: (err: Error) => void;
      private readonly record: (typeof instances)[number];
      constructor(init: { output: (frame: VideoFrame) => void; error: (err: Error) => void }) {
        this.onOut = init.output;
        this.onErr = init.error;
        this.record = {
          configured: [],
          decoded: [],
          closed: false,
          emit: (ts: number, w = 1170, h = 2532) => {
            const state = { closed: false };
            this.onOut({ timestamp: ts, displayWidth: w, displayHeight: h, close() { state.closed = true; } } as unknown as VideoFrame);
            return state;
          },
          fail: () => this.onErr(new Error('decode failure')),
        };
        instances.push(this.record);
      }
      configure(cfg: { codec: string; description?: BufferSource }) {
        this.state = 'configured';
        this.record.configured.push(cfg);
      }
      decode(chunk: FakeEncodedVideoChunk) {
        this.record.decoded.push(chunk);
      }
      reset() { this.state = 'unconfigured'; }
      close() { this.state = 'closed'; this.record.closed = true; }
    }
    vi.stubGlobal('EncodedVideoChunk', FakeEncodedVideoChunk);
    vi.stubGlobal('VideoDecoder', FakeVideoDecoder);

    const onVideoError = vi.fn();
    const screen = createScreen({ onVideoError });
    const shownImages: Array<string | null> = [];
    const paints: Array<{ w: number; h: number } | null> = [];
    screen.subscribe(src => shownImages.push(src));
    screen.subscribeVideo((paint: VideoPaint | null) => {
      paints.push(paint ? { w: paint.cropWidth, h: paint.cropHeight } : null);
    });

    // Delta before first keyframe is safely skipped while still calling onShown so acks never hang.
    const skippedDelta = vi.fn();
    screen.showVideo({ data: new Uint8Array([1, 2, 3]), key: false }, skippedDelta);
    expect(skippedDelta).toHaveBeenCalledTimes(1);
    expect(instances).toHaveLength(0);

    // Start decoding a still image, then a newer H.264 keyframe arrives before the still finishes.
    const staleStillAck = vi.fn();
    screen.show(jpeg(), staleStillAck);
    const keyAck = vi.fn();
    screen.showVideo({ data: new Uint8Array([0, 0, 0, 1, 0x65]), key: true, avcC: validAvcC, codedWidth: 1169, codedHeight: 2531 }, keyAck);
    expect(instances).toHaveLength(1);
    expect(instances[0].configured[0].codec).toBe('avc1.42c01f');
    const frame1 = instances[0].emit(instances[0].decoded[0].timestamp, 1170, 2532);
    expect(frame1.closed).toBe(true);
    expect(keyAck).toHaveBeenCalledTimes(1);
    expect(paints).toEqual([{ w: 1169, h: 2531 }]);

    // When the stale still finishes decoding, it must NOT overwrite or hide the live video.
    await finish(0);
    expect(staleStillAck).toHaveBeenCalledTimes(1);
    expect(shownImages).toEqual([]);
    expect(paints).toEqual([{ w: 1169, h: 2531 }]);

    // A fresh settled still arriving AFTER the video hides the video overlay cleanly once decoded.
    const settledStillAck = vi.fn();
    screen.show(jpeg(), settledStillAck);
    await finish(1);
    expect(settledStillAck).toHaveBeenCalledTimes(1);
    expect(shownImages).toEqual(['blob:frame-2']);
    expect(paints).toEqual([{ w: 1169, h: 2531 }, null]);

    // A subsequent delta frame reuses the configured decoder without needing avcC again.
    const deltaAck = vi.fn();
    screen.showVideo({ data: new Uint8Array([0, 0, 0, 1, 0x41]), key: false, codedWidth: 1169, codedHeight: 2531 }, deltaAck);
    const frame2 = instances[0].emit(instances[0].decoded[1].timestamp, 1170, 2532);
    expect(frame2.closed).toBe(true);
    expect(deltaAck).toHaveBeenCalledTimes(1);

    // Decoder error closes the decoder, drains pending acks, and fires onVideoError.
    const pendingAck = vi.fn();
    screen.showVideo({ data: new Uint8Array([0, 0, 0, 1, 0x41]), key: false }, pendingAck);
    instances[0].fail();
    expect(instances[0].closed).toBe(true);
    expect(pendingAck).toHaveBeenCalledTimes(1);
    expect(onVideoError).toHaveBeenCalledTimes(1);
  });
});
