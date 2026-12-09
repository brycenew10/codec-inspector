import { fourcc, readExact, u16le, u32le, u64le } from "./bytes";
import { codecFromFourcc } from "./codecs";
import { riffLabel } from "./labels";
import { analyzeTiming } from "./timing";
import type { AudioStream, BoxNode, ByteSource, Issue, PcmInfo, Progress, VideoStream } from "./types";

export interface RiffParse {
  container: "wav" | "avi";
  containerLabel: string;
  durationSec: number | null;
  video: VideoStream[];
  audio: AudioStream[];
  boxes: BoxNode[];
  issues: Issue[];
  notes: string[];
  timing: { frameCount: number | null; nominalFps: number | null; vfr: boolean; maxGopFrames: number | null } | null;
  pcm: PcmInfo | null;
}

function abort(signal?: AbortSignal) {
  if (signal?.aborted) {
    const err = new Error("cancelled");
    err.name = "InspectAbort";
    throw err;
  }
}

export async function parseRiff(
  source: ByteSource,
  _fileName: string,
  opts?: { signal?: AbortSignal; onProgress?: (p: Progress) => void },
): Promise<RiffParse> {
  const head = await readExact(source, 0, Math.min(12, source.size));
  const form = fourcc(head, 8);
  if (form === "WAVE") return parseWave(source, opts);
  if (form === "AVI " || form === "AVIX") return parseAvi(source, opts);
  return {
    container: "wav",
    containerLabel: `RIFF ${form.trim()}`,
    durationSec: null,
    video: [],
    audio: [],
    boxes: [],
    issues: [],
    notes: [`RIFF form “${form.trim()}” is recognized, but only WAVE and AVI are inspected.`],
    timing: null,
    pcm: null,
  };
}

async function parseWave(
  source: ByteSource,
  opts?: { signal?: AbortSignal; onProgress?: (p: Progress) => void },
): Promise<RiffParse> {
  const notes: string[] = [];
  const boxes: BoxNode[] = [];
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let format = 1;
  let byteRate = 0;
  let dataOffset = 0;
  let dataSize = 0;
  let dataSize64 = 0;
  const root: BoxNode = {
    id: "RIFF-0",
    kind: "RIFF",
    label: riffLabel("RIFF"),
    offset: 0,
    size: source.size,
    headerSize: 12,
    children: [],
  };
  boxes.push(root);
  let offset = 12;
  let seen = 0;
  while (offset + 8 <= source.size) {
    abort(opts?.signal);
    const hdr = await readExact(source, offset, 8);
    const kind = fourcc(hdr, 0);
    let size = u32le(hdr, 4);
    if (kind === "ds64" && size >= 24) {
      const body = await readExact(source, offset + 8, Math.min(size, 64));
      dataSize64 = u64le(body, 8);
    }
    if (kind === "fmt " && size >= 16 && size < 1024) {
      const body = await readExact(source, offset + 8, size);
      format = u16le(body, 0);
      channels = u16le(body, 2);
      sampleRate = u32le(body, 4);
      byteRate = u32le(body, 8);
      bits = u16le(body, 14);
    }
    if (kind === "data") {
      dataOffset = offset + 8;
      dataSize = size === 0xffffffff && dataSize64 ? dataSize64 : size;
      if (size === 0xffffffff) {
        root.children.push({
          id: `data-${offset.toString(16)}`,
          kind: "data",
          label: riffLabel("data"),
          offset,
          size: 8 + (dataSize64 || 0),
          headerSize: 8,
          children: [],
        });
        break;
      }
    }
    const nodeSize = 8 + size;
    root.children.push({
      id: `${kind.trim()}-${offset.toString(16)}`,
      kind: kind.trim() || kind,
      label: riffLabel(kind),
      offset,
      size: nodeSize,
      headerSize: 8,
      children: [],
    });
    seen++;
    opts?.onProgress?.({
      phase: riffLabel(kind),
      accountedBytes: Math.min(source.size, offset + 8),
      totalBytes: source.size,
      boxesSeen: seen,
      current: { kind: kind.trim(), label: riffLabel(kind), offset, size: nodeSize, header: Array.from(hdr) },
    });
    const advance = 8 + size + (size % 2);
    if (advance <= 0) break;
    offset += advance;
  }
  const bytes = dataSize64 || dataSize;
  const durationSec = byteRate > 0 && bytes > 0 ? bytes / byteRate : null;
  const pcmFormat = format === 1 && bits === 16 ? "s16le" : format === 3 && bits === 32 ? "f32le" : format === 1 && bits === 24 ? "s24le" : null;
  const codecName = format === 1 ? `PCM ${bits}-bit` : format === 3 ? `PCM float ${bits}-bit` : format === 0xfffe ? "PCM extensible" : `WAVE format ${format}`;
  const audio: AudioStream[] = channels
    ? [{
        index: 0,
        codecId: codecName,
        codecName,
        codecString: format === 1 ? "pcm" : null,
        profile: null,
        channels,
        sampleRate,
        bitDepth: bits || null,
        bitrate: byteRate ? byteRate * 8 : null,
        durationSec,
        language: null,
      }]
    : [];
  if (!channels) notes.push("WAVE file has no recognizable fmt chunk.");
  return {
    container: "wav",
    containerLabel: dataSize64 ? "RF64 WAVE" : "WAVE",
    durationSec,
    video: [],
    audio,
    boxes,
    issues: [],
    notes,
    timing: null,
    pcm: pcmFormat && dataOffset && bytes
      ? { offset: dataOffset, byteLength: Math.min(bytes, Math.max(0, source.size - dataOffset)), channels, sampleRate, bitsPerSample: bits, format: pcmFormat }
      : null,
  };
}

async function parseAvi(
  source: ByteSource,
  opts?: { signal?: AbortSignal; onProgress?: (p: Progress) => void },
): Promise<RiffParse> {
  const notes: string[] = ["AVI timing comes from the stream header and the idx1 / OpenDML index. It is not a per-frame timestamp table."];
  const boxes: BoxNode[] = [];
  const root: BoxNode = {
    id: "RIFF-0",
    kind: "RIFF",
    label: "AVI container",
    offset: 0,
    size: source.size,
    headerSize: 12,
    children: [],
  };
  boxes.push(root);
  let micro = 0;
  let totalFrames = 0;
  let width = 0;
  let height = 0;
  let scale = 0;
  let rate = 0;
  let length = 0;
  let handler = "";
  let videoFourcc = "";
  let bitCount = 0;
  let audioCodec = 0;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let moviData = 0;
  const index: { id: string; flags: number; offset: number; size: number }[] = [];

  async function walk(start: number, end: number, parent: BoxNode, depth: number) {
    let offset = start;
    while (offset + 8 <= end && offset + 8 <= source.size) {
      abort(opts?.signal);
      const hdr = await readExact(source, offset, 8);
      const kind = fourcc(hdr, 0);
      const size = u32le(hdr, 4);
      const dataStart = offset + 8;
      const dataEnd = Math.min(source.size, dataStart + size);
      const node: BoxNode = {
        id: `${kind.trim()}-${offset.toString(16)}`,
        kind: kind.trim() || kind,
        label: riffLabel(kind),
        offset,
        size: 8 + size,
        headerSize: 8,
        children: [],
      };
      parent.children.push(node);
      opts?.onProgress?.({
        phase: riffLabel(kind),
        accountedBytes: Math.min(source.size, dataStart),
        totalBytes: source.size,
        boxesSeen: parent.children.length,
        current: { kind: kind.trim(), label: node.label, offset, size: 8 + size, header: Array.from(hdr) },
      });
      if (kind === "LIST" && size >= 4) {
        const listType = fourcc(await readExact(source, dataStart, 4), 0);
        node.kind = listType.trim();
        node.label = riffLabel(listType);
        if (listType === "movi") moviData = dataStart + 4;
        if (depth < 8 && listType !== "movi") await walk(dataStart + 4, dataEnd, node, depth + 1);
      } else if (kind === "avih" && size >= 40 && size < 256) {
        const b = await readExact(source, dataStart, 40);
        micro = u32le(b, 0);
        totalFrames = u32le(b, 16);
        width = u32le(b, 32);
        height = u32le(b, 36);
      } else if (kind === "strh" && size >= 48 && size < 256) {
        const b = await readExact(source, dataStart, Math.min(size, 56));
        const typ = fourcc(b, 0);
        if (typ === "vids") {
          handler = fourcc(b, 4);
          scale = u32le(b, 20);
          rate = u32le(b, 24);
          length = u32le(b, 32);
        } else if (typ === "auds") {
          /* audio stream header; fmt in strf */
        }
      } else if (kind === "strf" && size >= 16 && size < 4096) {
        const b = await readExact(source, dataStart, Math.min(size, 64));
        if (b.length >= 16 && width === 0) {
          /* could be audio or video; video BITMAPINFOHEADER starts with biSize >= 40 */
        }
        const biSize = u32le(b, 0);
        if (biSize >= 40 && b.length >= 24) {
          width = width || Math.abs(u32le(b, 4));
          height = height || Math.abs(u32le(b, 8));
          bitCount = u16le(b, 14);
          videoFourcc = fourcc(b, 16);
        } else if (b.length >= 16) {
          audioCodec = u16le(b, 0);
          channels = u16le(b, 2);
          sampleRate = u32le(b, 4);
          bits = u16le(b, 14);
        }
      } else if (kind === "idx1" && size >= 16 && size < 32 * 1024 * 1024) {
        const count = Math.floor(size / 16);
        const cap = Math.min(count, 2_000_000);
        for (let i = 0; i < cap; i += 4096) {
          const n = Math.min(4096, cap - i);
          const raw = await readExact(source, dataStart + i * 16, n * 16);
          for (let j = 0; j < n; j++) {
            const o = j * 16;
            index.push({
              id: fourcc(raw, o),
              flags: u32le(raw, o + 4),
              offset: u32le(raw, o + 8),
              size: u32le(raw, o + 12),
            });
          }
        }
        if (count > cap) notes.push("AVI index is very long; only the first portion was checked.");
      }
      const advance = 8 + size + (size % 2);
      if (advance < 8) break;
      offset += advance;
    }
  }

  await walk(12, source.size, root, 0);
  const fps = scale > 0 && rate > 0 ? rate / scale : micro > 0 ? 1_000_000 / micro : null;
  const videoFrames = index.filter((e) => e.id.endsWith("dc") || e.id.endsWith("db"));
  const frames = videoFrames.length || length || totalFrames;
  const durationSec = fps && frames ? frames / fps : null;
  const codec = codecFromFourcc(videoFourcc || handler || "    ");
  if (codec.codecName === videoFourcc || codec.codecName.trim() === (videoFourcc || handler)) {
    codec.codecName = (videoFourcc || handler || "Video").trim();
  }
  const issues: Issue[] = [];
  if (fps && frames) {
    const nominal = Math.round(1_000_000 / fps);
    const sync: number[] = [];
    videoFrames.forEach((frame, i) => {
      if (frame.flags & 0x10) sync.push(i + 1);
    });
    const analysis = analyzeTiming({
      timescale: 1_000_000,
      declaredDurationTicks: totalFrames && fps ? Math.round((totalFrames / fps) * 1_000_000) : null,
      runs: [{ count: frames, delta: nominal }],
      ctts: [],
      uniformSize: null,
      sizeTable: null,
      frameCount: frames,
      syncSamples: videoFrames.length ? sync : null,
      fileSize: source.size,
      dataStart: 0,
      trackKind: "video",
      skipSizeChecks: true,
    });
    issues.push(...analysis.issues);
    const base = videoFrames.length && videoFrames[0].offset < moviData ? moviData : 0;
    for (let i = 0; i < videoFrames.length; i++) {
      const frame = videoFrames[i];
      if (frame.size === 0) {
        issues.push({
          id: `avi-zero-${i}`,
          kind: "zero-size-sample",
          severity: "error",
          pass: 1,
          timestampSec: fps ? i / fps : 0,
          frameNumber: i + 1,
          description: `AVI index entry ${i + 1} (${frame.id}) has size 0.`,
          byteOffset: base + frame.offset,
          sampleIndex: i,
        });
      } else if (base + frame.offset + frame.size > source.size) {
        issues.push({
          id: `avi-trunc-${i}`,
          kind: "truncated-file",
          severity: "error",
          pass: 1,
          timestampSec: fps ? i / fps : 0,
          frameNumber: i + 1,
          description: `AVI index entry ${i + 1} points past the end of the file. The index or the movie data looks truncated.`,
          byteOffset: base + frame.offset,
          sampleIndex: i,
        });
        break;
      }
    }
    if (totalFrames && videoFrames.length && videoFrames.length + 1 < totalFrames) {
      issues.push({
        id: "avi-short-index",
        kind: "missing-frames",
        severity: "warning",
        pass: 1,
        timestampSec: videoFrames.length / fps,
        frameNumber: videoFrames.length,
        description: `The AVI header declares ${totalFrames} frames but the index lists ${videoFrames.length}. The index is shorter than the declared duration.`,
        byteOffset: null,
        sampleIndex: videoFrames.length - 1,
      });
    }
  }

  const audioName = audioCodec === 1 ? `PCM ${bits}-bit` : audioCodec === 0xff ? "AAC" : audioCodec === 0x2000 ? "AC-3" : audioCodec ? `Audio 0x${audioCodec.toString(16)}` : "";
  return {
    container: "avi",
    containerLabel: "AVI",
    durationSec,
    video: width
      ? [{
          index: 0,
          codecId: (videoFourcc || handler || "vids").trim(),
          codecName: codec.codecName,
          codecString: (videoFourcc || handler || "").trim() || null,
          profile: codec.profile,
          badge: codec.badge,
          width,
          height,
          bitDepth: codec.bitDepth ?? (bitCount || null),
          chroma: codec.chroma,
          scanType: "unknown",
          frameRate: fps,
          frameRateMode: "cfr",
          durationSec,
          bitrate: null,
          frameCount: frames || null,
          language: null,
        }]
      : [],
    audio: channels
      ? [{
          index: 0,
          codecId: audioName,
          codecName: audioName,
          codecString: null,
          profile: null,
          channels,
          sampleRate,
          bitDepth: bits || null,
          bitrate: null,
          durationSec,
          language: null,
        }]
      : [],
    boxes,
    issues,
    notes,
    timing: fps ? { frameCount: frames || null, nominalFps: fps, vfr: false, maxGopFrames: null } : null,
    pcm: null,
  };
}
