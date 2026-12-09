import type { Issue, Progress, Report } from "@codec-inspector/core-ts";

export interface OpenedFile {
  name: string;
  size: number;
  path?: string;
  file?: File;
}

export interface WaveformState {
  min: number[];
  max: number[];
  filled: number;
  source: "pcm" | "ffmpeg" | "webaudio";
}

export interface DeepUpdate {
  completed: number;
  total: number;
  message: string;
  issues: Issue[];
  done: boolean;
  note: string | null;
}

export interface AboutInfo {
  ffmpeg: string | null;
  ffprobe: string | null;
}

export interface InspectorBackend {
  kind: "web" | "desktop";
  capabilities: {
    largeFiles: boolean;
    deepScan: "webcodecs" | "ffmpeg";
    preview: "media-element" | "thumbnail";
  };
  pickFile(): Promise<OpenedFile | null>;
  listenForPaths(cb: (file: OpenedFile) => void): Promise<() => void> | (() => void);
  inspect(file: OpenedFile, opts: { signal: AbortSignal; onProgress: (p: Progress) => void }): Promise<Report>;
  hexWindow(file: OpenedFile, offset: number, length: number): Promise<Uint8Array>;
  waveform(file: OpenedFile, report: Report, opts: { signal: AbortSignal; onPeaks: (w: WaveformState) => void }): Promise<void>;
  deepScan(file: OpenedFile, report: Report, mode: "suspect" | "full", opts: { signal: AbortSignal; onUpdate: (u: DeepUpdate) => void }): Promise<void>;
  previewFrame(file: OpenedFile, timeSec: number): Promise<string | null>;
  about(): Promise<AboutInfo>;
}

export type { Issue, Progress, Report };
