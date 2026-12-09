export type Severity = "info" | "warning" | "error";

export type IssueKind =
  | "timestamp-gap"
  | "missing-frames"
  | "duplicate-frames"
  | "vfr-jitter"
  | "out-of-order"
  | "negative-timestamp"
  | "zero-size-sample"
  | "truncated-sample"
  | "missing-keyframe"
  | "long-gop"
  | "truncated-file"
  | "duration-mismatch"
  | "decode-error"
  | "corrupt-frame"
  | "frozen-frames";

export type Badge = "h264" | "hevc" | "av1" | "prores" | "hap" | "notchlc" | "neutral";

export type ContainerKind =
  | "mp4"
  | "mov"
  | "mkv"
  | "webm"
  | "avi"
  | "wav"
  | "mp3"
  | "mxf"
  | "unknown";

export type ScanType = "progressive" | "interlaced" | "unknown";

export interface Issue {
  id: string;
  kind: IssueKind;
  severity: Severity;
  pass: 1 | 2;
  timestampSec: number;
  frameNumber: number | null;
  description: string;
  byteOffset: number | null;
  sampleIndex: number | null;
}

export interface BoxNode {
  id: string;
  kind: string;
  label: string;
  offset: number;
  size: number;
  headerSize: number;
  children: BoxNode[];
}

export interface VideoStream {
  index: number;
  codecId: string;
  codecName: string;
  codecString: string | null;
  profile: string | null;
  badge: Badge;
  width: number | null;
  height: number | null;
  bitDepth: number | null;
  chroma: string | null;
  scanType: ScanType;
  frameRate: number | null;
  frameRateMode: "cfr" | "vfr" | "unknown";
  durationSec: number | null;
  bitrate: number | null;
  frameCount: number | null;
  language: string | null;
}

export interface AudioStream {
  index: number;
  codecId: string;
  codecName: string;
  codecString: string | null;
  profile: string | null;
  channels: number | null;
  sampleRate: number | null;
  bitDepth: number | null;
  bitrate: number | null;
  durationSec: number | null;
  language: string | null;
}

export interface OtherStream {
  index: number;
  codecId: string;
  codecName: string;
  kind: string;
}

export interface ThresholdInfo {
  gapFactor: number;
  jitterRatio: number;
  shortFactor: number;
  longGopFrames: number;
  longGopSeconds: number;
  deepScanExhaustive: false;
  summary: string;
}

export interface TimingSummary {
  frameCount: number | null;
  nominalFps: number | null;
  vfr: boolean;
  maxGopFrames: number | null;
}

export interface Report {
  fileName: string;
  fileSize: number;
  container: ContainerKind;
  containerLabel: string;
  durationSec: number | null;
  overallBitrate: number | null;
  video: VideoStream[];
  audio: AudioStream[];
  other: OtherStream[];
  boxes: BoxNode[];
  issues: Issue[];
  notes: string[];
  thresholds: ThresholdInfo;
  timing: TimingSummary | null;
}

export interface Progress {
  phase: string;
  accountedBytes: number;
  totalBytes: number;
  boxesSeen: number;
  current?: {
    kind: string;
    label: string;
    offset: number;
    size: number;
    header: number[];
  };
}

export interface ByteSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface EncodedSample {
  data: Uint8Array;
  timestampUs: number;
  durationUs: number;
  key: boolean;
  offset: number;
  size: number;
}

export interface VideoAccess {
  codec: string;
  description: Uint8Array | null;
  width: number;
  height: number;
  timescale: number;
  frameCount: number;
  durationSec: number;
  codecId: string;
  badge: Badge;
  sampleIndexAt(timeSec: number): number;
  previousKey(index: number): number;
  getSample(index: number): Promise<EncodedSample | null>;
}

export interface PcmInfo {
  offset: number;
  byteLength: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  format: "s16le" | "s16be" | "s24le" | "f32le";
}

export interface InspectResult {
  report: Report;
  videoAccess: VideoAccess | null;
  pcm: PcmInfo | null;
}

export interface TimingRun {
  count: number;
  delta: number;
}

export interface CttsRun {
  count: number;
  offset: number;
}

export interface TimingInput {
  timescale: number;
  declaredDurationTicks: number | null;
  runs: TimingRun[];
  ctts: CttsRun[];
  uniformSize: number | null;
  sizeTable: number[] | null;
  frameCount: number;
  /** null = every sample is a sync sample. empty = none. 1-based. */
  syncSamples: number[] | null;
  fileSize: number;
  dataStart: number;
  trackKind: "video" | "audio";
  skipSizeChecks?: boolean;
}

export interface TimingAnalysis {
  issues: Issue[];
  notes: string[];
  nominalDelta: number | null;
  frameCount: number;
  vfr: boolean;
  maxGopFrames: number | null;
  durationTicks: number;
}
