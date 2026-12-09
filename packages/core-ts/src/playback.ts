import type { Report } from "./types";

export function playbackCandidates(report: Report): string[] {
  const out: string[] = [];
  const v = report.video[0];
  const a = report.audio[0];
  const vcodec = v?.codecString;
  const acodec = a?.codecString;
  if (report.container === "wav") out.push("audio/wav");
  if (report.container === "mp3") out.push("audio/mpeg");
  if (report.container === "webm" || report.container === "mkv") {
    const codecs = [vcodec === "vp9" ? "vp9" : vcodec === "vp8" ? "vp8" : vcodec, acodec === "opus" ? "opus" : acodec]
      .filter(Boolean)
      .join(", ");
    if (report.container === "webm") {
      out.push(codecs ? `video/webm; codecs="${codecs}"` : "video/webm");
    }
  }
  if (report.container === "mp4" || report.container === "mov") {
    const parts = [vcodec, acodec].filter((c): c is string => !!c && !c.startsWith("ap") && c !== "Hap1");
    if (parts.length) out.push(`video/mp4; codecs="${parts.join(", ")}"`);
    out.push("video/mp4");
    if (report.container === "mov") out.push("video/quicktime");
  }
  return out;
}
