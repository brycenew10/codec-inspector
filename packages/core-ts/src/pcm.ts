import { readExact } from "./bytes";
import type { ByteSource, PcmInfo } from "./types";

export interface PcmPeaks {
  min: number[];
  max: number[];
  filled: number;
  source: "pcm";
}

function frameRange(data: Uint8Array, frameBytes: number, channels: number, format: PcmInfo["format"], frameIndex: number): { lo: number; hi: number } {
  const o = frameIndex * frameBytes;
  if (o + frameBytes > data.length) return { lo: 0, hi: 0 };
  let lo = Infinity;
  let hi = -Infinity;
  for (let c = 0; c < channels; c++) {
    let v = 0;
    if (format === "s16le") {
      const b = o + c * 2;
      const n = data[b] | (data[b + 1] << 8);
      v = (n > 0x7fff ? n - 0x10000 : n) / 32768;
    } else if (format === "s16be") {
      const b = o + c * 2;
      const n = (data[b] << 8) | data[b + 1];
      v = (n > 0x7fff ? n - 0x10000 : n) / 32768;
    } else if (format === "s24le") {
      const b = o + c * 3;
      let n = data[b] | (data[b + 1] << 8) | (data[b + 2] << 16);
      if (n & 0x800000) n -= 0x1000000;
      v = n / 8388608;
    } else if (format === "f32le") {
      const b = o + c * 4;
      v = new DataView(data.buffer, data.byteOffset + b, 4).getFloat32(0, true);
    }
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  return { lo, hi };
}

/** Real PCM peaks. Large files are read in windows so the whole sample data is never buffered. */
export async function computePcmPeaks(
  source: ByteSource,
  pcm: PcmInfo,
  buckets = 720,
  signal?: AbortSignal,
): Promise<PcmPeaks> {
  const bytesPerSample = pcm.format === "s24le" ? 3 : pcm.format === "f32le" ? 4 : 2;
  const frameBytes = bytesPerSample * Math.max(1, pcm.channels);
  const frames = Math.floor(pcm.byteLength / frameBytes);
  const min = new Array<number>(buckets).fill(0);
  const max = new Array<number>(buckets).fill(0);
  const seen = new Uint8Array(buckets);
  if (frames <= 0 || frameBytes <= 0) return { min, max, filled: 0, source: "pcm" };
  const chunkFrames = Math.max(1, Math.floor(262144 / frameBytes));
  let frame = 0;
  let filled = 0;
  while (frame < frames) {
    if (signal?.aborted) {
      const err = new Error("cancelled");
      err.name = "InspectAbort";
      throw err;
    }
    const n = Math.min(chunkFrames, frames - frame);
    const byteOff = pcm.offset + frame * frameBytes;
    const data = await readExact(source, byteOff, n * frameBytes);
    for (let i = 0; i < n; i++) {
      const idx = frame + i;
      const b = Math.min(buckets - 1, Math.floor((idx * buckets) / frames));
      const { lo, hi } = frameRange(data, frameBytes, pcm.channels, pcm.format, i);
      if (!seen[b]) {
        min[b] = lo;
        max[b] = hi;
        seen[b] = 1;
      } else {
        min[b] = Math.min(min[b], lo);
        max[b] = Math.max(max[b], hi);
      }
      filled = Math.max(filled, b + 1);
    }
    frame += n;
  }
  return { min, max, filled, source: "pcm" };
}
