import { THRESHOLDS } from "./thresholds";
import type { Issue, IssueKind, Severity, TimingAnalysis, TimingInput, TimingRun } from "./types";

function nominalFromRuns(runs: TimingRun[]): number | null {
  const counts = new Map<number, number>();
  for (const run of runs) {
    if (run.count <= 0 || run.delta <= 0) continue;
    counts.set(run.delta, (counts.get(run.delta) ?? 0) + run.count);
  }
  let best: number | null = null;
  let bestCount = -1;
  for (const [delta, count] of counts) {
    if (count > bestCount) {
      best = delta;
      bestCount = count;
    }
  }
  return best;
}

function distinctPositive(runs: TimingRun[]): number {
  const s = new Set<number>();
  for (const run of runs) if (run.delta > 0 && run.count > 0) s.add(run.delta);
  return s.size;
}

function classify(delta: number, nominal: number | null): IssueKind | null {
  if (delta === 0) return "duplicate-frames";
  if (nominal == null || nominal <= 0) return null;
  const ratio = delta / nominal;
  if (ratio >= THRESHOLDS.gapFactor) return "timestamp-gap";
  if (ratio <= THRESHOLDS.shortFactor) return "duplicate-frames";
  if (Math.abs(ratio - 1) > THRESHOLDS.jitterRatio) return "vfr-jitter";
  return null;
}

function ms(ticks: number, timescale: number): string {
  const v = (ticks / timescale) * 1000;
  return v >= 100 ? v.toFixed(1) : v.toFixed(2);
}

function sec(ticks: number, timescale: number): string {
  return (ticks / timescale).toFixed(3);
}

interface OpenGroup {
  kind: IssueKind;
  frameNumber: number;
  timestampSec: number;
  count: number;
  delta: number;
  byteOffset: number | null;
  sampleIndex: number;
}

function describeGroup(g: OpenGroup, nominal: number | null, timescale: number): string {
  const nominalMs = nominal && nominal > 0 ? ms(nominal, timescale) : "unknown";
  if (g.kind === "timestamp-gap") {
    const missing = nominal && nominal > 0 ? Math.max(1, Math.round(g.delta / nominal) - 1) : 0;
    if (g.count === 1) {
      return `Gap at ${g.timestampSec.toFixed(3)}s (frame ${g.frameNumber}): this frame lasts ${ms(g.delta, timescale)} ms, about ${missing} frame(s) longer than the nominal ${nominalMs} ms.`;
    }
    return `Timestamp gap starting at ${g.timestampSec.toFixed(3)}s (frame ${g.frameNumber}), covering ${g.count} frames. The first lasts ${ms(g.delta, timescale)} ms versus the nominal ${nominalMs} ms.`;
  }
  if (g.kind === "vfr-jitter") {
    return `Variable frame timing starting at ${g.timestampSec.toFixed(3)}s (frame ${g.frameNumber}): ${g.count} frame(s) differ from the nominal ${nominalMs} ms by more than ${Math.round(THRESHOLDS.jitterRatio * 100)}%. This can be intentional variable frame rate.`;
  }
  return `Collapsed frame duration starting at ${g.timestampSec.toFixed(3)}s (frame ${g.frameNumber}), ${g.count} frame(s) at ${ms(g.delta, timescale)} ms versus the nominal ${nominalMs} ms. Possible duplicate or broken timestamp.`;
}

function severityFor(kind: IssueKind): Severity {
  switch (kind) {
    case "zero-size-sample":
    case "truncated-sample":
    case "truncated-file":
    case "decode-error":
    case "corrupt-frame":
      return "error";
    case "vfr-jitter":
    case "long-gop":
    case "frozen-frames":
    case "duplicate-frames":
    case "timestamp-gap":
    case "missing-frames":
    case "out-of-order":
    case "negative-timestamp":
    case "missing-keyframe":
    case "duration-mismatch":
      return kind === "vfr-jitter" || kind === "long-gop" || kind === "frozen-frames" ? "warning" : "warning";
    default:
      return "warning";
  }
}

function sizeOf(input: TimingInput, index: number): number | null {
  if (input.uniformSize != null) return input.uniformSize;
  if (input.sizeTable && index < input.sizeTable.length) return input.sizeTable[index];
  return null;
}

class CttsCursor {
  private i = 0;
  private left = 0;
  constructor(private readonly runs: { count: number; offset: number }[]) {
    this.left = runs.length ? runs[0].count : 0;
  }
  next(): number {
    if (this.runs.length === 0) return 0;
    while (this.i < this.runs.length && this.left <= 0) {
      this.i++;
      this.left = this.i < this.runs.length ? this.runs[this.i].count : 0;
    }
    if (this.i >= this.runs.length) return 0;
    this.left--;
    return this.runs[this.i].offset;
  }
}

/**
 * Pass 1 timing-table analyzer. Shared by the MP4, Matroska, and AVI parsers
 * and mirrored by the Rust desktop backend.
 */
export function analyzeTiming(input: TimingInput): TimingAnalysis {
  const notes: string[] = [];
  const issues: Issue[] = [];
  let seq = 0;
  const push = (issue: Omit<Issue, "id" | "pass">) => {
    if (issues.length >= THRESHOLDS.maxIssues) return;
    issues.push({ ...issue, id: `${issue.kind}-${issue.frameNumber ?? "x"}-${seq++}`, pass: 1 });
  };

  const nominal = nominalFromRuns(input.runs);
  const timescale = input.timescale > 0 ? input.timescale : 1;
  let open: OpenGroup | null = null;
  const flush = () => {
    if (!open) return;
    push({
      kind: open.kind,
      severity: severityFor(open.kind),
      timestampSec: open.timestampSec,
      frameNumber: open.frameNumber,
      description: describeGroup(open, nominal, timescale),
      byteOffset: open.byteOffset,
      sampleIndex: open.sampleIndex,
    });
    open = null;
  };

  const ctts = new CttsCursor(input.ctts);
  let sampleIndex = 0;
  let dts = 0;
  let byte = input.dataStart;
  let sizesStopped = input.skipSizeChecks === true;
  const haveSizes = input.uniformSize != null || (input.sizeTable != null && input.sizeTable.length > 0);
  if (!haveSizes) sizesStopped = true;

  const offsetLimit = timescale * THRESHOLDS.longGopSeconds;

  outer: for (const run of input.runs) {
    if (run.count <= 0) continue;
    for (let i = 0; i < run.count; i++) {
      if (sampleIndex >= THRESHOLDS.maxSamplesWalked) {
        notes.push(
          `Timing walk stopped after ${THRESHOLDS.maxSamplesWalked.toLocaleString()} samples. Later frames were not judged individually.`,
        );
        break outer;
      }
      const frame = sampleIndex + 1;
      const delta = run.delta;
      const comp = ctts.next();
      const cts = dts + comp;
      const size = sizesStopped ? null : sizeOf(input, sampleIndex);
      const sampleStart = byte;

      if (!sizesStopped && size != null) {
        if (size === 0) {
          push({
            kind: "zero-size-sample",
            severity: "error",
            timestampSec: dts / timescale,
            frameNumber: frame,
            description: `Frame ${frame} has a sample size of 0.`,
            byteOffset: byte,
            sampleIndex,
          });
        } else if (byte + size > input.fileSize) {
          push({
            kind: "truncated-sample",
            severity: "error",
            timestampSec: dts / timescale,
            frameNumber: frame,
            description: `Frame ${frame} at byte ${byte} extends past the end of the file (${input.fileSize} bytes).`,
            byteOffset: byte,
            sampleIndex,
          });
          push({
            kind: "truncated-file",
            severity: "error",
            timestampSec: dts / timescale,
            frameNumber: frame,
            description: `Sample data runs past the end of the file, starting at frame ${frame}. The file looks truncated or the index is longer than the media.`,
            byteOffset: byte,
            sampleIndex,
          });
          sizesStopped = true;
        } else {
          byte += size;
        }
      }

      const kind = input.trackKind === "audio" ? null : classify(delta, nominal);
      if (kind) {
        if (open && open.kind === kind) open.count++;
        else {
          flush();
          open = {
            kind,
            frameNumber: frame,
            timestampSec: dts / timescale,
            count: 1,
            delta,
            byteOffset: haveSizes ? sampleStart : null,
            sampleIndex,
          };
        }
      } else if (open) flush();

      if (input.trackKind === "video" && cts < 0) {
        const early = frame === 1 || dts < timescale;
        push({
          kind: "negative-timestamp",
          severity: early ? "warning" : "error",
          timestampSec: cts / timescale,
          frameNumber: frame,
          description: early
            ? `Composition time is ${sec(cts, timescale)}s at frame ${frame}. Encoders often start a file slightly below zero and players shift it. A negative time later in the file is a bad timestamp.`
            : `Negative composition time ${sec(cts, timescale)}s at frame ${frame}, past the start of the file.`,
          byteOffset: null,
          sampleIndex,
        });
      }
      if (input.trackKind === "video" && Math.abs(comp) > offsetLimit) {
        push({
          kind: "out-of-order",
          severity: "warning",
          timestampSec: dts / timescale,
          frameNumber: frame,
          description: `Composition offset at frame ${frame} moves the frame ${sec(Math.abs(comp), timescale)}s away from its decode time, past the ${THRESHOLDS.longGopSeconds}s reorder window. Normal B-frame reordering is smaller than this and is not flagged.`,
          byteOffset: null,
          sampleIndex,
        });
      }

      dts += delta;
      sampleIndex++;
    }
  }
  flush();

  const frameCount = sampleIndex;
  let maxGop: number | null = null;
  if (input.trackKind === "video" && frameCount > 0) {
    const fps = nominal && nominal > 0 ? timescale / nominal : 0;
    const limit = Math.max(THRESHOLDS.longGopFrames, Math.round(THRESHOLDS.longGopSeconds * fps));
    if (input.syncSamples == null) {
      maxGop = 1;
    } else if (input.syncSamples.length === 0) {
      maxGop = frameCount;
      push({
        kind: "missing-keyframe",
        severity: "warning",
        timestampSec: 0,
        frameNumber: 1,
        description:
          "No sync samples are listed for this video track, so a player has no keyframe index. The bitstream may still contain keyframes the index forgot.",
        byteOffset: null,
        sampleIndex: 0,
      });
    } else {
      const sync = [...input.syncSamples].filter((n) => n >= 1 && n <= frameCount).sort((a, b) => a - b);
      if (sync.length === 0 || sync[0] !== 1) {
        push({
          kind: "missing-keyframe",
          severity: "warning",
          timestampSec: 0,
          frameNumber: 1,
          description: "Frame 1 is not a sync sample. That is normal for some open GOPs and a problem if the file never presents a keyframe soon after.",
          byteOffset: null,
          sampleIndex: 0,
        });
      }
      const points = sync.length ? sync : [1];
      let max = 1;
      for (let i = 0; i < points.length; i++) {
        const next = i + 1 < points.length ? points[i + 1] : frameCount + 1;
        const distance = next - points[i];
        if (distance > max) max = distance;
        if (distance > limit) {
          push({
            kind: "long-gop",
            severity: "warning",
            timestampSec: 0,
            frameNumber: points[i],
            description: `Keyframe gap of ${distance} frames starting at frame ${points[i]} (threshold ${limit} frames). Long GOPs make scrubbing and error recovery harder. They are not by themselves corruption.`,
            byteOffset: null,
            sampleIndex: points[i] - 1,
          });
        }
      }
      maxGop = max;
    }
  }

  if (
    input.declaredDurationTicks != null &&
    nominal != null &&
    nominal > 0 &&
    dts + nominal < input.declaredDurationTicks * 0.98 &&
    input.declaredDurationTicks - dts >= 2 * nominal
  ) {
    push({
      kind: "missing-frames",
      severity: "warning",
      timestampSec: dts / timescale,
      frameNumber: Math.max(1, frameCount),
      description: `The sample table covers ${sec(dts, timescale)}s but the track header declares ${sec(input.declaredDurationTicks, timescale)}s. The index is shorter than the declared duration, which often means a truncated file or a dropped tail.`,
      byteOffset: null,
      sampleIndex: Math.max(0, frameCount - 1),
    });
  }

  if (issues.length >= THRESHOLDS.maxIssues) {
    notes.push(`Issue list stopped at ${THRESHOLDS.maxIssues}. There may be more.`);
  }

  return {
    issues,
    notes,
    nominalDelta: nominal,
    frameCount,
    vfr: distinctPositive(input.runs) > 1,
    maxGopFrames: maxGop,
    durationTicks: dts,
  };
}
