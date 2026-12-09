import { planDeepRegions, type PcmInfo, type Report } from "@codec-inspector/core-ts";
import type { DeepUpdate, InspectorBackend, OpenedFile, WaveformState } from "@codec-inspector/ui";

interface WorkerReport {
  type: "report";
  id: number;
  report: Report;
  pcm: PcmInfo | null;
  canDeep: boolean;
  deepReason: string | null;
}

export function createWebBackend(): InspectorBackend {
  const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  let seq = 1;
  let pcm: PcmInfo | null = null;
  let deepReason: string | null = null;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; onProgress?: (p: import("@codec-inspector/core-ts").Progress) => void; onWave?: (w: WaveformState) => void; onDeep?: (u: DeepUpdate) => void }>();

  worker.onmessage = (event: MessageEvent) => {
    const msg = event.data as { type: string; id: number; message?: string; progress?: import("@codec-inspector/core-ts").Progress; min?: number[]; max?: number[]; filled?: number; source?: WaveformState["source"]; done?: boolean; completed?: number; total?: number; issues?: DeepUpdate["issues"]; note?: string | null };
    const job = pending.get(msg.id);
    if (!job) return;
    if (msg.type === "progress" && msg.progress) job.onProgress?.(msg.progress);
    if (msg.type === "error") {
      pending.delete(msg.id);
      job.reject(new Error(msg.message ?? "Worker error"));
    }
    if (msg.type === "report") {
      const report = event.data as WorkerReport;
      pcm = report.pcm;
      deepReason = report.deepReason;
      pending.delete(msg.id);
      job.resolve(report.report);
    }
    if (msg.type === "waveform" && msg.done) {
      pending.delete(msg.id);
      job.onWave?.({ min: msg.min ?? [], max: msg.max ?? [], filled: msg.filled ?? 0, source: "pcm" });
      job.resolve(undefined);
    }
    if (msg.type === "deep") {
      job.onDeep?.({
        completed: msg.completed ?? 0,
        total: msg.total ?? 0,
        message: msg.message ?? "",
        issues: msg.issues ?? [],
        done: !!msg.done,
        note: msg.note ?? null,
      });
      if (msg.done) {
        pending.delete(msg.id);
        job.resolve(undefined);
      }
    }
  };

  function fileSource(file: File) {
    return {
      size: file.size,
      async read(offset: number, length: number) {
        const buf = await file.slice(offset, offset + length).arrayBuffer();
        return new Uint8Array(buf);
      },
    };
  }

  return {
    kind: "web",
    capabilities: { largeFiles: false, deepScan: "webcodecs", preview: "media-element" },
    pickFile() {
      return new Promise((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "video/*,audio/*,.mxf,.mov,.mkv,.mp4,.m4v,.wav,.mp3,.avi,.webm";
        input.onchange = () => {
          const file = input.files?.[0];
          resolve(file ? { name: file.name, size: file.size, file } : null);
        };
        input.click();
      });
    },
    listenForPaths() {
      return () => undefined;
    },
    inspect(file, opts) {
      if (!file.file) return Promise.reject(new Error("No file"));
      const id = seq++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve: (value) => resolve(value as Report), reject, onProgress: opts.onProgress });
        const abort = () => worker.postMessage({ type: "cancel" });
        opts.signal.addEventListener("abort", abort, { once: true });
        worker.postMessage({ type: "inspect", id, file: file.file });
      });
    },
    async hexWindow(file, offset, length) {
      if (!file.file) return new Uint8Array();
      const len = Math.max(0, Math.min(65536, length));
      const buf = await file.file.slice(offset, offset + len).arrayBuffer();
      return new Uint8Array(buf);
    },
    async waveform(file, report, opts) {
      if (pcm && file.file) {
        const id = seq++;
        await new Promise<void>((resolve, reject) => {
          pending.set(id, { resolve: () => resolve(), reject, onWave: opts.onPeaks });
          worker.postMessage({ type: "waveform", id });
        });
        return;
      }
      if (file.file && file.size <= 32 * 1024 * 1024 && report.audio.length) {
        try {
          const ctx = new AudioContext();
          const decoded = await ctx.decodeAudioData(await file.file.arrayBuffer());
          opts.onPeaks(peaksFromBuffer(decoded));
          await ctx.close();
        } catch {
          /* Keep the progress scanner. Do not invent peaks. */
        }
      }
    },
    async deepScan(file, report, mode, opts) {
      if (!file.file) return;
      if (deepReason) {
        opts.onUpdate({ completed: 0, total: 0, message: "Unavailable", issues: [], done: true, note: deepReason });
        return;
      }
      const plan = planDeepRegions({ durationSec: report.durationSec ?? 0, issueTimes: report.issues.map((i) => i.timestampSec), mode });
      const id = seq++;
      await new Promise<void>((resolve, reject) => {
        pending.set(id, {
          resolve: () => resolve(),
          reject,
          onDeep: (update) => opts.onUpdate({ ...update, note: update.note ?? (plan.capped ? "The region list was capped. This scan is not exhaustive." : update.note) }),
        });
        opts.signal.addEventListener("abort", () => worker.postMessage({ type: "cancel" }), { once: true });
        worker.postMessage({ type: "deep", id, mode });
      });
    },
    async previewFrame() {
      return null;
    },
    async about() {
      return { ffmpeg: null, ffprobe: null };
    },
  };
}

function peaksFromBuffer(buffer: AudioBuffer): WaveformState {
  const channel = buffer.getChannelData(0);
  const buckets = 720;
  const min = new Array<number>(buckets).fill(0);
  const max = new Array<number>(buckets).fill(0);
  const size = Math.max(1, Math.floor(channel.length / buckets));
  for (let b = 0; b < buckets; b++) {
    let lo = 0;
    let hi = 0;
    const start = b * size;
    const end = Math.min(channel.length, start + size);
    for (let i = start; i < end; i++) {
      const v = channel[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    min[b] = lo;
    max[b] = hi;
  }
  return { min, max, filled: buckets, source: "webaudio" };
}
