import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  formatBitrate,
  formatBytes,
  formatFps,
  formatHex,
  formatTimecode,
  playbackCandidates,
  reportToJson,
  reportToText,
  type Issue,
  type IssueKind,
  type Report,
} from "@codec-inspector/core-ts";
import type { DeepUpdate, InspectorBackend, OpenedFile, WaveformState } from "./backend";
import { CodecBadge, Grain, ScanVisual, severityColor } from "./bits";
import { HexPanel, type Highlight } from "./HexPanel";

const SETTINGS_KEY = "codec-inspector-settings";

interface Settings {
  theme: "dark" | "light";
  grain: boolean;
  deepMode: "suspect" | "full";
}

const FILTERS: { id: string; label: string; kinds?: IssueKind[] }[] = [
  { id: "all", label: "All" },
  { id: "gaps", label: "Gaps", kinds: ["timestamp-gap", "missing-frames"] },
  { id: "timing", label: "Timing", kinds: ["vfr-jitter", "duplicate-frames", "out-of-order", "negative-timestamp"] },
  { id: "structure", label: "Structure", kinds: ["zero-size-sample", "truncated-sample", "truncated-file", "missing-keyframe", "long-gop", "duration-mismatch"] },
  { id: "decode", label: "Decode", kinds: ["decode-error", "corrupt-frame"] },
  { id: "freeze", label: "Holds", kinds: ["frozen-frames"] },
];

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) return { theme: "dark", grain: true, deepMode: "suspect", ...JSON.parse(raw) };
  } catch { /* ignore */ }
  return { theme: "dark", grain: true, deepMode: "suspect" };
}

export function App({ backend }: { backend: InspectorBackend }) {
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [file, setFile] = useState<OpenedFile | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [progress, setProgress] = useState<import("@codec-inspector/core-ts").Progress | null>(null);
  const [parsing, setParsing] = useState(false);
  const [waveform, setWaveform] = useState<WaveformState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState("all");
  const [hexOpen, setHexOpen] = useState(false);
  const [highlight, setHighlight] = useState<Highlight | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [about, setAbout] = useState<{ ffmpeg: string | null; ffprobe: string | null } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [play, setPlay] = useState<{ can: boolean; mime: string; mse: boolean } | null>(null);
  const [thumb, setThumb] = useState<string | null>(null);
  const [deepMsg, setDeepMsg] = useState<string | null>(null);
  const [deepNote, setDeepNote] = useState<string | null>(null);
  const [deepRunning, setDeepRunning] = useState(false);
  const [playhead, setPlayhead] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const objectUrl = useRef<string | null>(null);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", settings.theme === "dark");
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }, [settings]);

  const openFile = useCallback(async (next: OpenedFile) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    objectUrl.current = next.file ? URL.createObjectURL(next.file) : null;
    setFile(next);
    setReport(null);
    setWaveform(null);
    setError(null);
    setSelected(null);
    setHighlight(null);
    setThumb(null);
    setPlay(null);
    setDeepMsg(null);
    setDeepNote(null);
    setParsing(true);
    setProgress({ phase: "Opening", accountedBytes: 0, totalBytes: next.size, boxesSeen: 0 });
    try {
      const result = await backend.inspect(next, { signal: controller.signal, onProgress: setProgress });
      if (controller.signal.aborted) return;
      setReport(result);
      setParsing(false);
      setProgress((p) => p ? { ...p, phase: "Index complete", accountedBytes: next.size } : p);
      if (next.file && backend.capabilities.preview === "media-element") {
        const video = document.createElement("video");
        const candidates = playbackCandidates(result);
        let can = false;
        let mime = "";
        let mse = false;
        for (const candidate of candidates) {
          const support = video.canPlayType(candidate);
          let mediaSource = false;
          try { mediaSource = MediaSource.isTypeSupported(candidate); } catch { mediaSource = false; }
          if (support || mediaSource) {
            can = true;
            mime = candidate;
            mse = mediaSource;
            break;
          }
        }
        setPlay({ can, mime, mse });
      }
      void backend.waveform(next, result, {
        signal: controller.signal,
        onPeaks: (wave) => {
          if (!controller.signal.aborted) setWaveform(wave);
        },
      }).catch(() => undefined);
      if (backend.capabilities.preview === "thumbnail") {
        const url = await backend.previewFrame(next, Math.min(0.5, (result.durationSec ?? 1) / 2));
        if (!controller.signal.aborted) setThumb(url);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setParsing(false);
      setError(err instanceof Error ? err.message : "Could not read that file.");
    }
  }, [backend]);

  useEffect(() => {
    const stop = backend.listenForPaths((next) => { void openFile(next); });
    return () => { void Promise.resolve(stop).then((un) => un()); };
  }, [backend, openFile]);

  useEffect(() => {
    const onDragOver = (event: DragEvent) => {
      if (backend.kind === "desktop") return;
      event.preventDefault();
      setDragging(true);
    };
    const onDragLeave = () => setDragging(false);
    const onDrop = (event: DragEvent) => {
      if (backend.kind === "desktop") return;
      event.preventDefault();
      setDragging(false);
      const dropped = event.dataTransfer?.files?.[0];
      if (dropped) void openFile({ name: dropped.name, size: dropped.size, file: dropped });
    };
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [backend.kind, openFile]);

  const issues = report?.issues ?? [];
  const filtered = useMemo(() => {
    const spec = FILTERS.find((f) => f.id === filter);
    if (!spec?.kinds) return issues;
    return issues.filter((issue) => spec.kinds?.includes(issue.kind));
  }, [issues, filter]);

  const selectIssue = async (issue: Issue) => {
    setSelected(issue.id);
    setPlayhead(issue.timestampSec);
    if (issue.byteOffset != null) {
      setHexOpen(true);
      setHighlight({ start: issue.byteOffset, end: issue.byteOffset + 16, label: issue.kind });
    }
    if (videoRef.current && play?.can) {
      videoRef.current.currentTime = Math.max(0, issue.timestampSec);
    }
    if (file && backend.capabilities.preview === "thumbnail") {
      const url = await backend.previewFrame(file, issue.timestampSec);
      if (url) setThumb(url);
    }
  };

  const runDeep = async () => {
    if (!file || !report || deepRunning) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setDeepRunning(true);
    setDeepMsg("Starting deep scan");
    try {
      await backend.deepScan(file, report, settings.deepMode, {
        signal: controller.signal,
        onUpdate: (update: DeepUpdate) => {
          setDeepMsg(update.done ? null : `${update.completed}/${update.total} · ${update.message}`);
          if (update.note) setDeepNote(update.note);
          if (update.issues.length) {
            setReport((prev) => prev ? { ...prev, issues: mergeIssues(prev.issues, update.issues) } : prev);
          }
        },
      });
    } catch (err) {
      if (!controller.signal.aborted) setDeepNote(err instanceof Error ? err.message : "Deep scan failed.");
    } finally {
      setDeepRunning(false);
    }
  };

  const duration = report?.durationSec ?? 0;
  const primary = report?.video[0];

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      <Grain on={settings.grain} />
      <header className="flex h-11 shrink-0 items-center gap-3 border-b border-border px-3">
        <div className="text-sm font-semibold tracking-tight">Bayline</div>
        <div className="text-sm text-muted-foreground">Codec inspector</div>
        <div className="ml-auto flex items-center gap-1.5">
          <button type="button" className="h-7 rounded-md border border-border px-2.5 text-xs" onClick={() => void backend.pickFile().then((f) => f && openFile(f))}>Open</button>
          <button type="button" className="h-7 rounded-md border border-border px-2.5 text-xs" onClick={() => setSettings((s) => ({ ...s, theme: s.theme === "dark" ? "light" : "dark" }))}>
            {settings.theme === "dark" ? "Light" : "Dark"}
          </button>
          <button type="button" className="h-7 rounded-md border border-border px-2 text-xs" aria-label="Settings" onClick={() => setSettingsOpen((v) => !v)}>⚙</button>
        </div>
      </header>
      {settingsOpen && (
        <div className="border-b border-border bg-card px-4 py-3 text-sm">
          <label className="mr-6 inline-flex items-center gap-2">
            <input type="checkbox" checked={settings.grain} onChange={(e) => setSettings((s) => ({ ...s, grain: e.target.checked }))} />
            Film grain and scanlines
          </label>
          <label className="inline-flex items-center gap-2">
            Deep scan
            <select className="border border-border bg-background px-2 py-1" value={settings.deepMode} onChange={(e) => setSettings((s) => ({ ...s, deepMode: e.target.value as Settings["deepMode"] }))}>
              <option value="suspect">Suspect regions + sparse sample</option>
              <option value="full">Full file, in fixed chunks</option>
            </select>
          </label>
          <button type="button" className="ml-4 text-xs text-muted-foreground underline" onClick={() => { setAboutOpen(true); void backend.about().then(setAbout); }}>About</button>
        </div>
      )}
      {backend.kind === "web" && (
        <div id="web-banner" className="border-b border-border bg-card px-4 py-2 text-[12px] text-warning">
          This browser build is for quick checks of smaller files. Multi-gigabyte show masters belong in the Codec Inspector desktop app, which memory-maps the file instead of loading it into the page.
          {file && file.size > 2 * 1024 * 1024 * 1024 && (
            <div className="mt-1">This file is over 2 GB. The browser only indexes headers and may still struggle.</div>
          )}
        </div>
      )}
      <div className="grid min-h-0 flex-1 grid-cols-1 xl:grid-cols-[minmax(0,1fr)_300px]">
        <main className="min-h-0 overflow-auto">
          {!report && !parsing && (
            <button
              id="drop-zone"
              type="button"
              className={`m-4 flex min-h-[460px] w-[calc(100%-2rem)] flex-col items-center justify-center border border-dashed ${dragging ? "border-foreground bg-accent" : "border-border bg-card"}`}
              onClick={() => void backend.pickFile().then((f) => f && openFile(f))}
            >
              <div className="text-lg">Drop a media file</div>
              <p className="mt-2 max-w-md text-center text-sm text-muted-foreground">Video, audio, or a show master. Parsed in the browser or on this machine. Nothing is uploaded.</p>
              <div className="mt-4 flex flex-wrap justify-center gap-1.5 text-[10px] uppercase tracking-[0.14em] text-muted-foreground">
                {["MP4", "MOV", "MKV", "WebM", "AVI", "WAV", "MP3", "MXF"].map((kind) => (
                  <span key={kind} className="border border-border px-1.5 py-0.5">{kind}</span>
                ))}
              </div>
            </button>
          )}
          {(parsing || report) && (
            <div className="space-y-3 p-4">
              <ScanVisual progress={progress} waveform={waveform} />
              {error && <p className="text-sm text-warning">{error}</p>}
              {report && (
                <section id="results" className="border border-border bg-card">
                  <div className="flex items-center gap-2 border-b border-border px-3 py-2">
                    <div className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">Streams</div>
                    <div className="ml-auto flex gap-1.5">
                      <button type="button" className="h-7 rounded-md border border-border px-2 text-xs" onClick={() => copyText(reportToText(withPlayback(report, play)), setCopied, "text")}>{copied === "text" ? "Copied" : "Copy text"}</button>
                      <button type="button" className="h-7 rounded-md border border-border px-2 text-xs" onClick={() => downloadJson(report, file?.name ?? "report")}>JSON</button>
                    </div>
                  </div>
                  <div className="space-y-4 p-3">
                    {report.video.map((stream) => (
                      <div key={`v${stream.index}`}>
                        <div className="mb-2 flex flex-wrap items-center gap-2">
                          <CodecBadge badge={stream.badge}>{stream.badge === "neutral" ? stream.codecId : stream.badge.toUpperCase()}</CodecBadge>
                          <div className="text-sm">{stream.codecName}</div>
                          {stream.codecString && <div className="font-mono text-xs text-muted-foreground">{stream.codecString}</div>}
                        </div>
                        <Def rows={[
                          ["Resolution", stream.width && stream.height ? `${stream.width} × ${stream.height}` : "—"],
                          ["Frame rate", `${formatFps(stream.frameRate)}${stream.frameRateMode === "vfr" ? " VFR" : stream.frameRateMode === "cfr" ? " CFR" : ""}`],
                          ["Duration", formatTimecode(stream.durationSec)],
                          ["Bitrate", formatBitrate(stream.bitrate)],
                          ["Bit depth", stream.bitDepth ? `${stream.bitDepth}-bit` : "—"],
                          ["Chroma", stream.chroma ?? "—"],
                          ["Scan", stream.scanType],
                          ["Frames", stream.frameCount?.toLocaleString() ?? "—"],
                        ]} />
                      </div>
                    ))}
                    {report.audio.map((stream) => (
                      <div key={`a${stream.index}`}>
                        <div className="mb-2 text-sm">{stream.codecName}{stream.codecString ? <span className="ml-2 font-mono text-xs text-muted-foreground">{stream.codecString}</span> : null}</div>
                        <Def rows={[
                          ["Channels", stream.channels?.toString() ?? "—"],
                          ["Sample rate", stream.sampleRate ? `${stream.sampleRate} Hz` : "—"],
                          ["Bit depth", stream.bitDepth ? `${stream.bitDepth}-bit` : "—"],
                          ["Bitrate", formatBitrate(stream.bitrate)],
                          ["Duration", formatTimecode(stream.durationSec)],
                        ]} />
                      </div>
                    ))}
                    {!report.video.length && !report.audio.length && <p className="text-sm text-muted-foreground">No elementary streams were identified.</p>}
                    {report.notes.map((note) => <p key={note} className="text-[12px] text-warning">{note}</p>)}
                  </div>
                </section>
              )}
              {report && (
                <section id="timeline" className="border border-border bg-card p-3">
                  <div className="mb-2 text-[10px] uppercase tracking-[0.14em] text-muted-foreground">Timeline</div>
                  <div
                    className="relative h-14 cursor-pointer border border-border bg-background"
                    onClick={(event) => {
                      if (!duration) return;
                      const rect = event.currentTarget.getBoundingClientRect();
                      const time = ((event.clientX - rect.left) / rect.width) * duration;
                      setPlayhead(time);
                      if (videoRef.current) videoRef.current.currentTime = time;
                      if (file && backend.capabilities.preview === "thumbnail") void backend.previewFrame(file, time).then((url) => url && setThumb(url));
                    }}
                  >
                    {duration > 0 && <div className="absolute top-0 bottom-0 w-px bg-foreground" style={{ left: `${(playhead / duration) * 100}%` }} />}
                    {issues.map((issue) => (
                      <button
                        key={issue.id}
                        type="button"
                        title={issue.description}
                        className={`absolute top-2 h-8 w-1.5 -translate-x-1/2 ${severityColor(issue.severity)} ${selected === issue.id ? "ring-1 ring-foreground" : ""}`}
                        style={{ left: `${duration ? (issue.timestampSec / duration) * 100 : 0}%` }}
                        onClick={(event) => { event.stopPropagation(); void selectIssue(issue); }}
                      />
                    ))}
                  </div>
                  <div className="mt-1 flex justify-between font-mono text-[10px] text-muted-foreground">
                    <span>{formatTimecode(0)}</span>
                    <span>{formatTimecode(duration || null)}</span>
                  </div>
                </section>
              )}
              {report && (
                <section className="border border-border bg-card">
                  <div className="flex flex-wrap items-center gap-1 border-b border-border px-3 py-2">
                    <div className="mr-2 text-[10px] uppercase tracking-[0.14em] text-muted-foreground">Issues</div>
                    {FILTERS.map((item) => (
                      <button key={item.id} type="button" className={`h-6 rounded-md border px-2 text-[11px] ${filter === item.id ? "border-foreground bg-primary text-primary-foreground" : "border-border"}`} onClick={() => setFilter(item.id)}>{item.label}</button>
                    ))}
                    <div className="ml-auto flex items-center gap-2">
                      <button type="button" className="h-7 rounded-md border border-border px-2 text-xs" disabled={!report || deepRunning} onClick={() => void runDeep()}>{deepRunning ? "Scanning" : "Deep scan"}</button>
                      {deepRunning && <button type="button" className="h-7 rounded-md border border-border px-2 text-xs" onClick={() => abortRef.current?.abort()}>Cancel</button>}
                    </div>
                  </div>
                  <div className="px-3 py-2 text-[12px] text-muted-foreground">{report.thresholds.summary}</div>
                  {deepMsg && <div className="px-3 pb-2 text-[12px]">{deepMsg}</div>}
                  {deepNote && <div className="px-3 pb-2 text-[12px] text-warning">{deepNote}</div>}
                  <ul className="max-h-64 overflow-auto">
                    {filtered.length === 0 && <li className="px-3 py-3 text-sm text-muted-foreground">Pass 1 found nothing in this filter.</li>}
                    {filtered.map((issue) => (
                      <li key={issue.id}>
                        <button type="button" className={`flex w-full gap-3 px-3 py-2 text-left text-sm ${selected === issue.id ? "bg-accent" : ""}`} onClick={() => void selectIssue(issue)}>
                          <span className={`mt-1 h-2 w-2 shrink-0 ${severityColor(issue.severity)}`} />
                          <span>
                            <span className="font-mono text-xs text-muted-foreground">{formatTimecode(issue.timestampSec)} · frame {issue.frameNumber ?? "—"} · pass {issue.pass}</span>
                            <span className="block">{issue.description}</span>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {report && file && (
                <section className="border border-border bg-card">
                  <button type="button" className="flex w-full items-center px-3 py-2 text-left text-[10px] uppercase tracking-[0.14em] text-muted-foreground" onClick={() => setHexOpen((v) => !v)}>
                    {hexOpen ? "▾" : "▸"} Hex dump
                  </button>
                  {hexOpen && (
                    <HexPanel
                      file={file}
                      boxes={report.boxes}
                      highlight={highlight}
                      onJump={(offset) => setHighlight({ start: offset, end: offset + 16, label: formatHex(offset) })}
                      load={(offset, length) => backend.hexWindow(file, offset, length)}
                    />
                  )}
                </section>
              )}
            </div>
          )}
        </main>
        <aside className="min-h-0 overflow-auto border-t border-border p-4 xl:border-t-0 xl:border-l">
          <div className="text-[10px] uppercase tracking-[0.14em] text-muted-foreground">File</div>
          <div className="mt-2 truncate text-sm">{file?.name ?? "No file"}</div>
          <Def rows={[
            ["Container", report?.containerLabel ?? "—"],
            ["Size", formatBytes(file?.size ?? null)],
            ["Duration", formatTimecode(report?.durationSec ?? null)],
            ["Overall", formatBitrate(report?.overallBitrate ?? null)],
            ["Nominal", formatFps(report?.timing?.nominalFps ?? primary?.frameRate ?? null)],
            ["Max GOP", report?.timing?.maxGopFrames?.toString() ?? "—"],
          ]} />
          <div id="preview" className="mt-4 border border-border bg-background">
            {backend.capabilities.preview === "media-element" && objectUrl.current && play?.can && file && file.size < 2 * 1024 * 1024 * 1024 ? (
              <video ref={videoRef} className="max-h-44 w-full" src={objectUrl.current} controls />
            ) : thumb ? (
              <img src={thumb} alt="Preview frame" className="max-h-44 w-full object-contain" />
            ) : (
              <div className="px-3 py-6 text-center text-[12px] text-muted-foreground">
                {play && !play.can ? "This browser cannot play the file natively." : "Preview appears when a frame can be shown."}
              </div>
            )}
          </div>
          {play && <p className="mt-2 text-[11px] text-muted-foreground">canPlayType {play.can ? "yes" : "no"}{play.mime ? ` · ${play.mime}` : ""} · MediaSource {play.mse ? "yes" : "no"}</p>}
          {backend.kind === "desktop" && <p className="mt-2 text-[11px] text-muted-foreground">Desktop preview is one ffmpeg frame. The file is not handed to the webview.</p>}
        </aside>
      </div>
      <footer className="flex h-7 shrink-0 items-center justify-between border-t border-border px-3 font-mono text-[10px] text-muted-foreground">
        <span>{report ? `${report.containerLabel} · ${formatBytes(report.fileSize)} · ${formatBitrate(report.overallBitrate)}` : "Drop anywhere"}</span>
        <span>{backend.kind === "desktop" ? "desktop · mmap" : "web · local only"} · {issues.length} issues</span>
      </footer>
      {aboutOpen && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-4" onClick={() => setAboutOpen(false)}>
          <div className="max-w-lg border border-border bg-card p-4 text-sm" onClick={(e) => e.stopPropagation()}>
            <div className="mb-2 font-semibold">About Codec Inspector</div>
            <p>Files stay on this machine. The web build never uploads them. The desktop build memory-maps the file and sends only small windows and structured metadata into the interface.</p>
            <p className="mt-2">Pass 1 reads container timing tables. Pass 2 decodes only the regions you ask for, with the thresholds shown on the issue list. Neither pass certifies that every frame is clean.</p>
            {about?.ffmpeg && <p className="mt-2 font-mono text-xs">{about.ffmpeg}</p>}
            {about?.ffprobe && <p className="font-mono text-xs">{about.ffprobe}</p>}
            <p className="mt-2 text-[12px] text-muted-foreground">
              The desktop app runs FFmpeg and ffprobe as separate sidecar programs for waveforms, deep scans, and thumbnails. FFmpeg is licensed under the LGPL v2.1 or later. Source: https://ffmpeg.org and https://github.com/FFmpeg/FFmpeg. Linux and Windows use the LGPL builds from BtbN FFmpeg-Builds. Apple silicon uses the static LGPL build from PattingHead/cutdone-ffmpeg. Intel macOS uses the static LGPL core build from soloradish/ffmpeg-dist (v8.1.2-r1). This application does not link FFmpeg into its own binary.
            </p>
            <button type="button" className="mt-3 h-7 rounded-md border border-border px-2 text-xs" onClick={() => setAboutOpen(false)}>Close</button>
          </div>
        </div>
      )}
    </div>
  );
}

function Def({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="mt-2 grid grid-cols-[110px_1fr] gap-y-1 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="font-mono text-[13px]">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function mergeIssues(current: Issue[], extra: Issue[]): Issue[] {
  const seen = new Set(current.map((issue) => issue.id));
  return [...current, ...extra.filter((issue) => !seen.has(issue.id))];
}

function withPlayback(report: Report, play: { can: boolean; mime: string; mse: boolean } | null): Report {
  if (!play) return report;
  return { ...report, notes: [...report.notes, `Browser playback: canPlayType ${play.can ? "yes" : "no"}${play.mime ? ` (${play.mime})` : ""}, MediaSource ${play.mse ? "yes" : "no"}.`] };
}

async function copyText(text: string, setCopied: (v: string | null) => void, kind: string) {
  await navigator.clipboard.writeText(text);
  setCopied(kind);
  setTimeout(() => setCopied(null), 1200);
}

function downloadJson(report: Report, name: string) {
  const blob = new Blob([reportToJson(report)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${name.replace(/\.[^.]+$/, "")}.codec.json`;
  a.click();
  URL.revokeObjectURL(url);
}
