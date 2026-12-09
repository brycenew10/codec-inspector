import { formatBitrate, formatBytes, formatFps, formatTimecode } from "./format";
import type { Report } from "./types";

export function reportToText(report: Report): string {
  const lines: string[] = [];
  lines.push("Codec Inspector");
  lines.push(`File: ${report.fileName}`);
  lines.push(`Size: ${formatBytes(report.fileSize)}`);
  lines.push(`Container: ${report.containerLabel}`);
  lines.push(`Duration: ${formatTimecode(report.durationSec)}`);
  lines.push(`Overall bitrate: ${formatBitrate(report.overallBitrate)}`);
  lines.push("");
  if (!report.video.length && !report.audio.length) lines.push("No elementary streams were identified.");
  for (const v of report.video) {
    lines.push(`Video ${v.index + 1}: ${v.codecName}${v.codecString ? ` (${v.codecString})` : ""}`);
    const shape = [v.width && v.height ? `${v.width}×${v.height}` : null, formatFps(v.frameRate), v.scanType !== "unknown" ? v.scanType : null, v.bitDepth ? `${v.bitDepth}-bit` : null, v.chroma]
      .filter(Boolean)
      .join("  ");
    if (shape) lines.push(`  ${shape}`);
    if (v.bitrate) lines.push(`  Bitrate: ${formatBitrate(v.bitrate)}`);
    if (v.frameCount) lines.push(`  Frames: ${v.frameCount}`);
  }
  for (const a of report.audio) {
    lines.push(`Audio ${a.index + 1}: ${a.codecName}${a.codecString ? ` (${a.codecString})` : ""}`);
    const shape = [a.channels ? `${a.channels} ch` : null, a.sampleRate ? `${a.sampleRate} Hz` : null, a.bitDepth ? `${a.bitDepth}-bit` : null]
      .filter(Boolean)
      .join("  ");
    if (shape) lines.push(`  ${shape}`);
    if (a.bitrate) lines.push(`  Bitrate: ${formatBitrate(a.bitrate)}`);
  }
  lines.push("");
  if (!report.issues.length) lines.push("Pass 1: no timing or structure issues found.");
  else {
    lines.push(`Issues (${report.issues.length}):`);
    for (const issue of report.issues) {
      lines.push(`- [${issue.severity}] ${issue.kind} @ ${formatTimecode(issue.timestampSec)} frame ${issue.frameNumber ?? "—"}: ${issue.description}`);
    }
  }
  lines.push("");
  lines.push(report.thresholds.summary);
  for (const note of report.notes) lines.push(`Note: ${note}`);
  return lines.join("\n");
}

export function reportToJson(report: Report): string {
  return JSON.stringify(report, null, 2);
}
