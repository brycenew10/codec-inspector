import { THRESHOLDS } from "./thresholds";
import type { Issue, VideoAccess } from "./types";
import type { ScanRegion } from "./regions";

export async function deepScanWeb(opts: {
  video: VideoAccess;
  regions: ScanRegion[];
  signal: AbortSignal;
  onProgress?: (done: number, total: number, message: string) => void;
}): Promise<{ issues: Issue[]; notes: string[] }> {
  const notes: string[] = [];
  const issues: Issue[] = [];
  const Decoder = (globalThis as { VideoDecoder?: typeof VideoDecoder }).VideoDecoder;
  if (!Decoder) {
    notes.push("Deep scan isn't available here: this browser has no WebCodecs VideoDecoder. Pass 1 timing results still stand.");
    return { issues, notes };
  }
  const config: VideoDecoderConfig = {
    codec: opts.video.codec,
    codedWidth: opts.video.width,
    codedHeight: opts.video.height,
    description: opts.video.description ?? undefined,
  };
  let supported = false;
  try {
    supported = (await Decoder.isConfigSupported(config)).supported === true;
  } catch {
    supported = false;
  }
  if (!supported) {
    notes.push(
      `Deep scan isn't available for ${opts.video.codec} in this browser. Pass 1 timing results still stand.`,
    );
    return { issues, notes };
  }

  let seq = 0;
  for (let r = 0; r < opts.regions.length; r++) {
    if (opts.signal.aborted) {
      notes.push("Deep scan cancelled.");
      break;
    }
    const region = opts.regions[r];
    opts.onProgress?.(r, opts.regions.length, `Decoding ${region.reason} window at ${region.startSec.toFixed(2)}s`);
    const start = opts.video.previousKey(opts.video.sampleIndexAt(region.startSec));
    const end = Math.max(start, opts.video.sampleIndexAt(region.endSec));
    const last = Math.min(end, start + 180, opts.video.frameCount - 1);
    try {
      const frames = await decodeRange(opts.video, start, last, opts.signal, config);
      const freeze = await frozenRun(frames);
      for (const frame of frames) frame.close();
      if (freeze) {
        issues.push({
          id: `freeze-${seq++}`,
          kind: "frozen-frames",
          severity: "info",
          pass: 2,
          timestampSec: region.startSec,
          frameNumber: start + freeze.at,
          description: `Decoded frames from ${region.startSec.toFixed(3)}s stay nearly identical for ${freeze.length} frames (mean absolute difference under ${THRESHOLDS.freezeMad} on a 32×18 downsample). This can be a freeze or a deliberate hold. The check is only inside this sampled window.`,
          byteOffset: null,
          sampleIndex: start + freeze.at,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (opts.signal.aborted || message === "cancelled") {
        notes.push("Deep scan cancelled.");
        break;
      }
      const corrupt = /corrupt|invalid|conceal|explode/i.test(message);
      issues.push({
        id: `decode-${seq++}`,
        kind: corrupt ? "corrupt-frame" : "decode-error",
        severity: "error",
        pass: 2,
        timestampSec: region.startSec,
        frameNumber: start + 1,
        description: `Decoder reported an error in the window starting at ${region.startSec.toFixed(3)}s: ${message}`,
        byteOffset: null,
        sampleIndex: start,
      });
    }
  }
  opts.onProgress?.(opts.regions.length, opts.regions.length, "Deep scan finished");
  notes.push(
    "Pass 2 decoded suspect regions plus a sparse sample. It is not an exhaustive frame-by-frame review, and a clean result does not prove every frame is valid.",
  );
  return { issues, notes };
}

async function decodeRange(
  video: VideoAccess,
  start: number,
  end: number,
  signal: AbortSignal,
  config: VideoDecoderConfig,
): Promise<VideoFrame[]> {
  const frames: VideoFrame[] = [];
  let failed: Error | null = null;
  const decoder = new VideoDecoder({
    output: (frame) => frames.push(frame),
    error: (error) => {
      failed = error instanceof Error ? error : new Error(String(error));
    },
  });
  try {
    decoder.configure(config);
    for (let i = start; i <= end; i++) {
      if (signal.aborted) throw new Error("cancelled");
      if (failed) throw failed;
      const sample = await video.getSample(i);
      if (!sample || sample.size <= 0) continue;
      decoder.decode(new EncodedVideoChunk({
        type: sample.key || i === start ? "key" : "delta",
        timestamp: sample.timestampUs,
        duration: Math.max(1, sample.durationUs),
        data: sample.data,
      }));
    }
    if (failed) throw failed;
    await decoder.flush();
    if (failed) throw failed;
    return frames;
  } catch (error) {
    for (const frame of frames) frame.close();
    throw error;
  } finally {
    try { decoder.close(); } catch { /* already closed */ }
  }
}

async function frozenRun(frames: VideoFrame[]): Promise<{ at: number; length: number } | null> {
  if (frames.length < THRESHOLDS.freezeMinFrames || typeof createImageBitmap !== "function") return null;
  const bits: Uint8ClampedArray[] = [];
  for (const frame of frames) {
    try {
      const bitmap = await createImageBitmap(frame, { resizeWidth: 32, resizeHeight: 18, resizeQuality: "pixelated" });
      const canvas = new OffscreenCanvas(32, 18);
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        bitmap.close();
        return null;
      }
      ctx.drawImage(bitmap, 0, 0);
      bits.push(ctx.getImageData(0, 0, 32, 18).data);
      bitmap.close();
    } catch {
      return null;
    }
  }
  let run = 1;
  let runAt = 0;
  for (let i = 1; i < bits.length; i++) {
    if (meanAbs(bits[i - 1], bits[i]) < THRESHOLDS.freezeMad) {
      run++;
      if (run >= THRESHOLDS.freezeMinFrames) return { at: runAt, length: run };
    } else {
      run = 1;
      runAt = i;
    }
  }
  return null;
}

function meanAbs(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  const n = Math.min(a.length, b.length) / 4;
  if (n <= 0) return 999;
  let sum = 0;
  for (let i = 0; i < a.length && i < b.length; i += 4) {
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
  }
  return sum / (n * 3);
}
