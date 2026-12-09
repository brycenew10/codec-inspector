import { useEffect, useRef } from "react";
import type { Badge, BoxNode, Issue, Progress } from "@codec-inspector/core-ts";
import { formatHex } from "@codec-inspector/core-ts";
import type { WaveformState } from "./backend";

const BADGE_CLASS: Record<Badge, string> = {
  h264: "border-[#c4783a]/55 bg-[#c4783a]/15 text-[#6d3d12] dark:text-[#f0c39a]",
  hevc: "border-[#2f8f86]/55 bg-[#2f8f86]/15 text-[#0e4f4a] dark:text-[#9ee0db]",
  av1: "badge-av1 border-[#7a5cff]/70 bg-[#7a5cff]/15 text-[#3a2a8a] dark:text-[#ddd6ff]",
  prores: "border-[#3d8c4a]/55 bg-[#3d8c4a]/15 text-[#1c5a28] dark:text-[#b7e4be]",
  hap: "border-[#c44b7a]/55 bg-[#c44b7a]/15 text-[#7a2348] dark:text-[#f6c4d6]",
  notchlc: "border-[#3a6fbf]/55 bg-[#3a6fbf]/15 text-[#1d3f73] dark:text-[#c5d8f5]",
  neutral: "border-border bg-muted text-muted-foreground",
};

export function CodecBadge({ badge, children }: { badge: Badge; children: string }) {
  return (
    <span className={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[11px] leading-4 ${BADGE_CLASS[badge]}`}>
      {children}
    </span>
  );
}

export function ScanVisual({ progress, waveform }: { progress: Progress | null; waveform: WaveformState | null }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    canvas.width = Math.max(1, Math.floor(width * dpr));
    canvas.height = Math.max(1, Math.floor(height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const styles = getComputedStyle(canvas);
    const fg = styles.color || "#e8e8e8";
    ctx.clearRect(0, 0, width, height);
    ctx.strokeStyle = fg;
    ctx.globalAlpha = 0.18;
    ctx.beginPath();
    ctx.moveTo(0, height / 2);
    ctx.lineTo(width, height / 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
    if (waveform && waveform.filled > 0) {
      const n = waveform.min.length;
      const bw = width / n;
      for (let i = 0; i < waveform.filled; i++) {
        const lo = waveform.min[i];
        const hi = waveform.max[i];
        const y1 = height / 2 - hi * (height * 0.42);
        const y2 = height / 2 - lo * (height * 0.42);
        ctx.globalAlpha = 0.9;
        ctx.fillStyle = fg;
        ctx.fillRect(i * bw + 0.5, Math.min(y1, y2), Math.max(1, bw - 1), Math.max(1, Math.abs(y2 - y1)));
      }
      return;
    }
    const frac = progress && progress.totalBytes > 0 ? Math.max(0, Math.min(1, progress.accountedBytes / progress.totalBytes)) : 0;
    const bars = 72;
    for (let i = 0; i < bars; i++) {
      const x = (i + 0.5) * (width / bars);
      const on = (i + 0.5) / bars <= frac;
      const h = 8 + ((i * 17) % 11);
      ctx.globalAlpha = on ? 0.85 : 0.16;
      ctx.fillStyle = fg;
      ctx.fillRect(x - 1, height / 2 - h / 2, 2, h);
    }
    ctx.globalAlpha = 0.9;
    ctx.fillRect(0, height - 2, width * frac, 2);
  }, [progress, waveform]);

  const frac = progress && progress.totalBytes > 0 ? Math.round((progress.accountedBytes / progress.totalBytes) * 100) : 0;
  const header = progress?.current?.header?.map((b) => b.toString(16).padStart(2, "0")).join(" ");
  return (
    <section className="border border-border bg-card">
      <div className="flex items-center justify-between px-3 py-2 text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
        <span>{waveform ? `Waveform · ${waveform.source === "ffmpeg" ? "ffmpeg" : waveform.source === "webaudio" ? "decoded audio" : "PCM"}` : progress?.phase ?? "Scanner"}</span>
        <span>{waveform ? "real samples" : progress ? `${frac}% indexed` : "idle"}</span>
      </div>
      <canvas ref={ref} className="h-24 w-full text-foreground" />
      {!waveform && progress?.current && (
        <div className="truncate px-3 pb-2 font-mono text-[11px] text-muted-foreground">
          {progress.current.kind} · {progress.current.label} · {formatHex(progress.current.offset)}
          {header ? `  ${header}` : ""}
        </div>
      )}
      {!waveform && (
        <p className="px-3 pb-2 text-[11px] text-muted-foreground">Scanner shows bytes indexed, not audio. A waveform appears only after real samples are decoded.</p>
      )}
    </section>
  );
}

export function Grain({ on }: { on: boolean }) {
  if (!on) return null;
  return <div className="grain-overlay" aria-hidden="true" />;
}

export interface FlatBox {
  node: BoxNode;
  depth: number;
}

export function flattenBoxes(nodes: BoxNode[], open: Set<string>, depth = 0, out: FlatBox[] = []): FlatBox[] {
  for (const node of nodes) {
    out.push({ node, depth });
    if (node.children.length && open.has(node.id)) flattenBoxes(node.children, open, depth + 1, out);
  }
  return out;
}

export function severityColor(severity: Issue["severity"]): string {
  if (severity === "error") return "bg-[#b55252]";
  if (severity === "warning") return "bg-warning";
  return "bg-muted-foreground";
}
