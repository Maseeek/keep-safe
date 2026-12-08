import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import {
  createFlvAvcParser,
  createJpegToH264Encoder,
  findH264Encoder,
  parseJpegDimensions,
} from '../src/h264';

/** Minimal synthetic SOF0 JPEG header with arbitrary width/height. */
function fakeSofJpeg(width: number, height: number): Buffer {
  const buf = Buffer.alloc(17);
  buf[0] = 0xff; buf[1] = 0xd8; // SOI
  buf[2] = 0xff; buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 4);     // segment length
  buf[6] = 8;                   // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[15] = 0xff; buf[16] = 0xd9; // EOI
  return buf;
}

/** Builds a valid FLV stream carrying one avcC sequence header and encoded AVC tags. */
function buildFlv(avcC: Buffer, frames: Array<{ data: Buffer; key: boolean; ptsMs: number }>): Buffer {
  const parts: Buffer[] = [Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x01, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00, 0x00])];
  const pushTag = (ptsMs: number, frameType: number, packetType: number, payload: Buffer) => {
    const body = Buffer.concat([Buffer.from([(frameType << 4) | 7, packetType, 0, 0, 0]), payload]);
    const header = Buffer.alloc(11);
    header[0] = 9; // video tag
    header[1] = (body.length >> 16) & 0xff;
    header[2] = (body.length >> 8) & 0xff;
    header[3] = body.length & 0xff;
    header[4] = (ptsMs >> 16) & 0xff;
    header[5] = (ptsMs >> 8) & 0xff;
    header[6] = ptsMs & 0xff;
    header[7] = (ptsMs >>> 24) & 0xff;
    const prev = Buffer.alloc(4);
    prev.writeUInt32BE(11 + body.length, 0);
    parts.push(header, body, prev);
  };
  pushTag(0, 1, 0, avcC);
  for (const frame of frames) pushTag(frame.ptsMs, frame.key ? 1 : 2, 1, frame.data);
  return Buffer.concat(parts);
}

describe('H.264 video streaming helpers', () => {
  it('parses exact dimensions from JPEG SOF headers and rejects invalid buffers', () => {
    expect(parseJpegDimensions(fakeSofJpeg(1170, 2532))).toEqual({ width: 1170, height: 2532 });
    expect(parseJpegDimensions(fakeSofJpeg(391, 845))).toEqual({ width: 391, height: 845 });
    expect(parseJpegDimensions(Buffer.from('not-a-jpeg'))).toBeUndefined();
    expect(parseJpegDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBeUndefined();
  });

  it('demuxes avcC config and AVCC video tags regardless of chunk boundaries', () => {
    const avcC = Buffer.from([0x01, 0x42, 0xc0, 0x1f, 0xff, 0xe1, 0x00, 0x02, 0x67, 0x42]);
    const input = [
      { data: Buffer.from('idr-nal-bytes-0001'), key: true, ptsMs: 1 },
      { data: Buffer.from('p-slice-0002'), key: false, ptsMs: 17 },
      { data: Buffer.from('p-slice-0003'), key: false, ptsMs: 33 },
    ];
    const flv = buildFlv(avcC, input);
    for (const chunkSize of [1, 3, 7, 32, flv.length]) {
      let seenConfig: Buffer | undefined;
      const seenFrames: Array<{ data: Buffer; key: boolean; ptsMs: number }> = [];
      const parser = createFlvAvcParser(
        cfg => { seenConfig = cfg; },
        frame => { seenFrames.push(frame); },
      );
      for (let i = 0; i < flv.length; i += chunkSize) {
        parser.push(flv.subarray(i, i + chunkSize));
      }
      expect(seenConfig).toEqual(avcC);
      expect(seenFrames).toEqual(input);
    }
  });

  it('respects KEEP_SAFE_H264=off to allow clean fallback testing', async () => {
    expect(await findH264Encoder({ ...process.env, KEEP_SAFE_H264: 'off' })).toBeUndefined();
  });

  it('encodes real Chromium frames into compact H.264 AVCC access units, preserves odd dimensions, and forces keyframes on reset', async () => {
    const ffmpeg = await findH264Encoder();
    if (!ffmpeg) return; // Skip cleanly on hosts without ffmpeg + libx264.

    const browser = await chromium.launch({ headless: true });
    const jpegs: Buffer[] = [];
    try {
      const page = await browser.newPage({ viewport: { width: 391, height: 845 }, deviceScaleFactor: 2 });
      const cards = Array.from({ length: 20 }, (_, i) =>
        `<div style="padding:16px;margin:8px;border-radius:10px;background:linear-gradient(${i * 23}deg,#245,#83a);color:#fff;font:700 18px monospace;">Row ${i + 1}</div>`,
      ).join('');
      await page.setContent(`<!doctype html><body style="margin:0;background:#111;"><div id="hud" style="position:fixed;top:0;left:0;right:0;background:#000;color:#0f0;font:700 22px monospace;padding:6px;">0</div><div style="padding-top:40px;">${cards}</div></body>`);
      for (let i = 0; i < 6; i++) {
        await page.evaluate(n => { document.getElementById('hud')!.textContent = `tick ${n}`; }, i);
        jpegs.push(await page.screenshot({ type: 'jpeg', quality: 68 }));
      }
    } finally {
      await browser.close();
    }

    const encoder = createJpegToH264Encoder({ ffmpeg, quality: 'high' });
    try {
      // Non-JPEG mock payloads return undefined cleanly without crashing.
      expect(await encoder.encode(Buffer.from('mock-jpeg'))).toBeUndefined();

      const first = await encoder.encode(jpegs[0]);
      expect(first?.length).toBeGreaterThanOrEqual(1);
      expect(first![0].key).toBe(true);
      expect(first![0].avcC).toBeTruthy();
      expect(first![0].codedWidth).toBe(782); // 391 * 2
      expect(first![0].codedHeight).toBe(1690); // 845 * 2

      const deltas: number[] = [];
      for (let i = 1; i < jpegs.length; i++) {
        const encoded = await encoder.encode(jpegs[i]);
        expect(encoded?.length).toBe(1);
        expect(encoded![0].key).toBe(false);
        expect(encoded![0].avcC).toBeUndefined();
        deltas.push(encoded![0].data.length);
      }
      const avgJpeg = jpegs.slice(1).reduce((s, b) => s + b.length, 0) / (jpegs.length - 1);
      const avgDelta = deltas.reduce((s, n) => s + n, 0) / deltas.length;
      // H.264 delta P-frames are orders of magnitude smaller than full JPEG frames.
      expect(avgDelta).toBeLessThan(avgJpeg / 10);

      // requestKeyframe forces a fresh IDR keyframe with avcC config.
      encoder.requestKeyframe();
      const reset = await encoder.encode(jpegs[5]);
      expect(reset?.length).toBeGreaterThanOrEqual(1);
      expect(reset![0].key).toBe(true);
      expect(reset![0].avcC).toBeTruthy();

      // Compact tier scales down cleanly and emits a fresh keyframe + avcC.
      encoder.setQuality('compact');
      const compact = await encoder.encode(jpegs[5]);
      expect(compact?.length).toBeGreaterThanOrEqual(1);
      expect(compact![0].key).toBe(true);
      expect(compact![0].avcC).toBeTruthy();
      expect(compact![0].codedWidth).toBeLessThanOrEqual(780);
    } finally {
      encoder.close();
    }
  }, 45_000);
});
