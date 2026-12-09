import { fourcc, hexBytes, readExact } from "./bytes";
import { thresholdInfo } from "./thresholds";
import { parseMatroska } from "./matroska";
import { parseMp3 } from "./mp3";
import { parseMp4 } from "./mp4";
import { parseMxf } from "./mxf";
import { parseRiff } from "./riff";
import type { ByteSource, InspectResult, Progress, Report } from "./types";

function empty(fileName: string, source: ByteSource, container: Report["container"], label: string): Report {
  return {
    fileName,
    fileSize: source.size,
    container,
    containerLabel: label,
    durationSec: null,
    overallBitrate: null,
    video: [],
    audio: [],
    other: [],
    boxes: [],
    issues: [],
    notes: [],
    thresholds: thresholdInfo(),
    timing: null,
  };
}

function withBitrate(report: Report): Report {
  if (report.durationSec && report.durationSec > 0) {
    report.overallBitrate = (report.fileSize * 8) / report.durationSec;
  }
  return report;
}

async function looksLikeIso(source: ByteSource, head: Uint8Array): Promise<boolean> {
  if (head.length < 8) return false;
  const kind = fourcc(head, 4);
  if (["ftyp", "moov", "mdat", "free", "wide", "skip", "uuid", "pnot"].includes(kind)) return true;
  return source.size >= 12 && kind === "ftyp";
}

export async function inspectMedia(
  source: ByteSource,
  fileName: string,
  opts?: { signal?: AbortSignal; onProgress?: (p: Progress) => void },
): Promise<InspectResult> {
  if (source.size < 12) {
    const report = empty(fileName, source, "unknown", "Unknown");
    report.notes.push("This file is too small to be a media container. Nothing was uploaded.");
    return { report, videoAccess: null, pcm: null };
  }
  const head = await readExact(source, 0, Math.min(64, source.size));
  opts?.onProgress?.({
    phase: "Reading file header",
    accountedBytes: head.length,
    totalBytes: source.size,
    boxesSeen: 0,
    current: { kind: "head", label: "File header", offset: 0, size: head.length, header: Array.from(head.subarray(0, 16)) },
  });

  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    const parsed = await parseMatroska(source, fileName, opts);
    const report = withBitrate({
      ...empty(fileName, source, parsed.container, parsed.containerLabel),
      durationSec: parsed.durationSec,
      video: parsed.video,
      audio: parsed.audio,
      boxes: parsed.boxes,
      issues: parsed.issues,
      notes: parsed.notes,
      timing: parsed.timing,
    });
    return { report, videoAccess: null, pcm: null };
  }

  if ((fourcc(head, 0) === "RIFF" || fourcc(head, 0) === "RF64") && head.length >= 12) {
    const parsed = await parseRiff(source, fileName, opts);
    const report = withBitrate({
      ...empty(fileName, source, parsed.container, parsed.containerLabel),
      durationSec: parsed.durationSec,
      video: parsed.video,
      audio: parsed.audio,
      boxes: parsed.boxes,
      issues: parsed.issues,
      notes: parsed.notes,
      timing: parsed.timing,
    });
    return { report, videoAccess: null, pcm: parsed.pcm };
  }

  if (head[0] === 0x06 && head[1] === 0x0e && head[2] === 0x2b && head[3] === 0x34) {
    const parsed = await parseMxf(source, fileName, opts);
    const report = empty(fileName, source, "mxf", "MXF");
    report.notes = parsed.notes;
    return { report, videoAccess: null, pcm: null };
  }

  if (await looksLikeIso(source, head)) {
    const parsed = await parseMp4(source, fileName, opts);
    const report = withBitrate({
      ...empty(fileName, source, parsed.reportParts.container, parsed.reportParts.containerLabel),
      durationSec: parsed.reportParts.durationSec,
      video: parsed.reportParts.video,
      audio: parsed.reportParts.audio,
      boxes: parsed.reportParts.boxes,
      issues: parsed.reportParts.issues,
      notes: parsed.reportParts.notes,
      timing: parsed.reportParts.timing,
    });
    return { report, videoAccess: parsed.videoAccess, pcm: parsed.pcm };
  }

  if (
    (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) ||
    (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)
  ) {
    const parsed = await parseMp3(source, fileName, opts);
    const report = withBitrate({
      ...empty(fileName, source, "mp3", "MPEG audio"),
      durationSec: parsed.durationSec,
      audio: parsed.audio,
      notes: parsed.notes,
    });
    return { report, videoAccess: null, pcm: null };
  }

  const report = empty(fileName, source, "unknown", "Unknown");
  report.notes.push("This file does not look like a media container Codec Inspector can read. Nothing was uploaded.");
  report.notes.push(`First bytes: ${hexBytes(head, 16)}`);
  return { report, videoAccess: null, pcm: null };
}
