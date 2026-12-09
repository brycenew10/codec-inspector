import { computePcmPeaks, deepScanWeb, inspectMedia, planDeepRegions, type ByteSource, type PcmInfo, type Report, type VideoAccess } from "@codec-inspector/core-ts";

function fileSource(file: File): ByteSource {
  return {
    size: file.size,
    async read(offset, length) {
      const buf = await file.slice(offset, offset + length).arrayBuffer();
      return new Uint8Array(buf);
    },
  };
}

let controller = new AbortController();
let video: VideoAccess | null = null;
let pcm: PcmInfo | null = null;
let report: Report | null = null;
let currentFile: File | null = null;

function post(message: unknown) {
  (self as unknown as Worker).postMessage(message);
}

self.onmessage = (event: MessageEvent) => {
  const msg = event.data as { type: string; id?: number; file?: File; mode?: "suspect" | "full" };
  if (msg.type === "cancel") {
    controller.abort();
    return;
  }
  if (msg.type === "inspect" && msg.file && msg.id != null) void inspect(msg.file, msg.id);
  if (msg.type === "waveform" && msg.id != null) void waveform(msg.id);
  if (msg.type === "deep" && msg.id != null && msg.mode) void deep(msg.id, msg.mode);
};

async function inspect(file: File, id: number) {
  controller.abort();
  controller = new AbortController();
  const signal = controller.signal;
  currentFile = file;
  try {
    const result = await inspectMedia(fileSource(file), file.name, {
      signal,
      onProgress: (progress) => post({ type: "progress", id, progress }),
    });
    video = result.videoAccess;
    pcm = result.pcm;
    report = result.report;
    post({
      type: "report",
      id,
      report: result.report,
      pcm: result.pcm,
      canDeep: result.videoAccess != null,
      deepReason: reason(result.report, result.videoAccess != null),
    });
  } catch (error) {
    post({ type: "error", id, message: error instanceof Error ? error.message : "Parse failed" });
  }
}

async function waveform(id: number) {
  if (!pcm || !currentFile) {
    post({ type: "waveform", id, min: [], max: [], filled: 0, source: "pcm", done: true });
    return;
  }
  try {
    const peaks = await computePcmPeaks(fileSource(currentFile), pcm, 720, controller.signal);
    post({ type: "waveform", id, ...peaks, done: true });
  } catch (error) {
    post({ type: "error", id, message: error instanceof Error ? error.message : "Waveform failed" });
  }
}

async function deep(id: number, mode: "suspect" | "full") {
  if (!video || !report) {
    post({
      type: "deep",
      id,
      completed: 0,
      total: 0,
      message: "Deep scan unavailable",
      issues: [],
      done: true,
      note: reason(report, false),
    });
    return;
  }
  const plan = planDeepRegions({
    durationSec: report.durationSec ?? video.durationSec,
    issueTimes: report.issues.map((issue) => issue.timestampSec),
    mode,
  });
  const result = await deepScanWeb({
    video,
    regions: plan.regions,
    signal: controller.signal,
    onProgress: (completed, total, message) => post({ type: "deep", id, completed, total, message, issues: [], done: false, note: plan.capped ? "Region list was capped." : null }),
  });
  post({
    type: "deep",
    id,
    completed: plan.regions.length,
    total: plan.regions.length,
    message: "Deep scan finished",
    issues: result.issues,
    done: true,
    note: result.notes.join(" "),
  });
}

function reason(current: Report | null, canDeep: boolean): string | null {
  if (canDeep) return null;
  const codec = current?.video[0]?.codecName;
  if (!current?.video.length) return "There is no video track to decode.";
  return `Deep scan isn't available for ${codec ?? "this codec"} in the browser. Pass 1 timing results still stand.`;
}
