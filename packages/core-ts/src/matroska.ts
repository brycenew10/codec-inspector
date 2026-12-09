import { readExact } from "./bytes";
import { describeAvc, describeHevc, describeMatroskaCodec } from "./codecs";
import { ebmlLabel } from "./labels";
import { analyzeTiming } from "./timing";
import type { AudioStream, BoxNode, ByteSource, Issue, Progress, VideoStream } from "./types";

const ID = {
  EBML: 0x1a45dfa3,
  DocType: 0x4282,
  Segment: 0x18538067,
  Info: 0x1549a966,
  TimecodeScale: 0x2ad7b1,
  Duration: 0x4489,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackType: 0x83,
  CodecID: 0x86,
  CodecPrivate: 0x63a2,
  DefaultDuration: 0x23e383,
  Video: 0xe0,
  PixelWidth: 0xb0,
  PixelHeight: 0xba,
  Audio: 0xe1,
  SamplingFrequency: 0xb5,
  Channels: 0x9f,
  BitDepth: 0x6264,
  Cluster: 0x1f43b675,
  Timecode: 0xe7,
  SimpleBlock: 0xa3,
  BlockGroup: 0xa0,
  Block: 0xa1,
  Cues: 0x1c53bb6b,
  SeekHead: 0x114d9b74,
} as const;

const NAME: Record<number, string> = {
  [ID.EBML]: "EBML",
  [ID.DocType]: "DocType",
  [ID.Segment]: "Segment",
  [ID.Info]: "Info",
  [ID.TimecodeScale]: "TimecodeScale",
  [ID.Duration]: "Duration",
  [ID.Tracks]: "Tracks",
  [ID.TrackEntry]: "TrackEntry",
  [ID.TrackNumber]: "TrackNumber",
  [ID.TrackType]: "TrackType",
  [ID.CodecID]: "CodecID",
  [ID.CodecPrivate]: "CodecPrivate",
  [ID.Video]: "Video",
  [ID.PixelWidth]: "PixelWidth",
  [ID.PixelHeight]: "PixelHeight",
  [ID.Audio]: "Audio",
  [ID.SamplingFrequency]: "SamplingFrequency",
  [ID.Channels]: "Channels",
  [ID.BitDepth]: "BitDepth",
  [ID.Cluster]: "Cluster",
  [ID.Timecode]: "Timecode",
  [ID.SimpleBlock]: "SimpleBlock",
  [ID.BlockGroup]: "BlockGroup",
  [ID.Block]: "Block",
  [ID.Cues]: "Cues",
  [ID.SeekHead]: "SeekHead",
};

const TREE_IDS = new Set<number>([
  ID.EBML, ID.DocType, ID.Segment, ID.Info, ID.Tracks, ID.TrackEntry, ID.Video, ID.Audio, ID.CodecID, ID.Cues, ID.SeekHead,
]);

interface Track {
  number: number;
  type: number;
  codecId: string;
  width: number | null;
  height: number | null;
  channels: number | null;
  sampleRate: number | null;
  bitDepth: number | null;
  defaultDurationNs: number | null;
  codecPrivate: Uint8Array | null;
  timesNs: number[];
  keyframes: number[];
  laced: boolean;
}

export interface MatroskaParse {
  container: "mkv" | "webm";
  containerLabel: string;
  durationSec: number | null;
  video: VideoStream[];
  audio: AudioStream[];
  boxes: BoxNode[];
  issues: Issue[];
  notes: string[];
  timing: { frameCount: number | null; nominalFps: number | null; vfr: boolean; maxGopFrames: number | null } | null;
}

function abort(signal?: AbortSignal) {
  if (signal?.aborted) {
    const err = new Error("cancelled");
    err.name = "InspectAbort";
    throw err;
  }
}

function readVint(data: Uint8Array, offset: number, keepMarker: boolean): { value: number; length: number; unknown: boolean } | null {
  if (offset >= data.length || data[offset] === 0) return null;
  const first = data[offset];
  let mask = 0x80;
  let length = 1;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length++;
  }
  if (length > 8 || offset + length > data.length) return null;
  let value = keepMarker ? first : first & (mask - 1);
  for (let i = 1; i < length; i++) value = value * 256 + data[offset + i];
  if (!Number.isSafeInteger(value)) return null;
  let unknown = false;
  if (!keepMarker) {
    const bits = 7 * length;
    const max = bits >= 53 ? Number.MAX_SAFE_INTEGER : 2 ** bits - 1;
    unknown = value === max;
  }
  return { value, length, unknown };
}

function uintOf(data: Uint8Array): number {
  let n = 0;
  for (const b of data) n = n * 256 + b;
  return n;
}

function floatOf(data: Uint8Array): number | null {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length === 4) return view.getFloat32(0);
  if (data.length === 8) return view.getFloat64(0);
  return null;
}

async function headerAt(source: ByteSource, offset: number) {
  if (offset + 2 > source.size) return null;
  const peek = await readExact(source, offset, Math.min(12, source.size - offset));
  const id = readVint(peek, 0, true);
  if (!id) return null;
  const size = readVint(peek, id.length, false);
  if (!size) return null;
  return { id: id.value, idLen: id.length, size: size.value, sizeLen: size.length, unknown: size.unknown };
}

export async function parseMatroska(
  source: ByteSource,
  _fileName: string,
  opts?: { signal?: AbortSignal; onProgress?: (p: Progress) => void },
): Promise<MatroskaParse> {
  const notes: string[] = [];
  const boxes: BoxNode[] = [];
  const tracks: Track[] = [];
  let docType = "matroska";
  let timecodeScale = 1_000_000;
  let durationUnits: number | null = null;
  let clusterCount = 0;
  let firstCluster = 0;
  let boxesSeen = 0;
  let openTrack: Track | null = null;

  async function onElement(id: number, payload: number, size: number, unknown: boolean, end: number) {
    if (id === ID.DocType && !unknown && size < 64) {
      docType = new TextDecoder().decode(await readExact(source, payload, size)).replace(/\0/g, "");
    } else if (id === ID.TimecodeScale && !unknown && size <= 8) {
      timecodeScale = uintOf(await readExact(source, payload, size)) || timecodeScale;
    } else if (id === ID.Duration && !unknown && size <= 8) {
      durationUnits = floatOf(await readExact(source, payload, size));
    } else if (id === ID.TrackNumber && openTrack && !unknown && size <= 8) {
      openTrack.number = uintOf(await readExact(source, payload, size));
    } else if (id === ID.TrackType && openTrack && !unknown && size <= 4) {
      openTrack.type = uintOf(await readExact(source, payload, size));
    } else if (id === ID.CodecID && openTrack && !unknown && size < 128) {
      openTrack.codecId = new TextDecoder().decode(await readExact(source, payload, size)).replace(/\0/g, "");
    } else if (id === ID.PixelWidth && openTrack && !unknown && size <= 8) {
      openTrack.width = uintOf(await readExact(source, payload, size));
    } else if (id === ID.PixelHeight && openTrack && !unknown && size <= 8) {
      openTrack.height = uintOf(await readExact(source, payload, size));
    } else if (id === ID.Channels && openTrack && !unknown && size <= 4) {
      openTrack.channels = uintOf(await readExact(source, payload, size));
    } else if (id === ID.BitDepth && openTrack && !unknown && size <= 4) {
      openTrack.bitDepth = uintOf(await readExact(source, payload, size));
    } else if (id === ID.SamplingFrequency && openTrack && !unknown && size <= 8) {
      openTrack.sampleRate = floatOf(await readExact(source, payload, size));
    } else if (id === ID.DefaultDuration && openTrack && !unknown && size <= 8) {
      openTrack.defaultDurationNs = uintOf(await readExact(source, payload, size));
    } else if (id === ID.CodecPrivate && openTrack && !unknown && size < 1_048_576) {
      openTrack.codecPrivate = await readExact(source, payload, size);
    }
    void end;
  }

  async function readBlock(payload: number, size: number, clusterUnits: number) {
    if (size < 4 || tracks.length === 0) return;
    const peek = await readExact(source, payload, Math.min(16, size));
    const trackV = readVint(peek, 0, false);
    if (!trackV || trackV.length + 3 > peek.length) return;
    const rawTc = (peek[trackV.length] << 8) | peek[trackV.length + 1];
    const signed = rawTc > 0x7fff ? rawTc - 0x10000 : rawTc;
    const flags = peek[trackV.length + 2];
    const track = tracks.find((t) => t.number === trackV.value);
    if (!track || track.type !== 1) return;
    if (track.timesNs.length >= 5_000_000) return;
    track.timesNs.push((clusterUnits + signed) * timecodeScale);
    if ((flags & 0x80) !== 0) track.keyframes.push(track.timesNs.length);
    if ((flags & 0x06) !== 0) track.laced = true;
  }

  async function walkCluster(start: number, end: number, inherited: number | null) {
    let clusterUnits = inherited ?? 0;
    let cursor = start;
    while (cursor + 2 <= end && cursor + 2 <= source.size) {
      abort(opts?.signal);
      const el = await headerAt(source, cursor);
      if (!el) break;
      const payload = cursor + el.idLen + el.sizeLen;
      const childEnd = el.unknown ? end : Math.min(end, payload + el.size);
      if (el.id === ID.Timecode && !el.unknown && el.size <= 8) {
        clusterUnits = uintOf(await readExact(source, payload, el.size));
      } else if ((el.id === ID.SimpleBlock || el.id === ID.Block) && !el.unknown) {
        await readBlock(payload, el.size, clusterUnits);
      } else if (el.id === ID.BlockGroup && !el.unknown) {
        await walkCluster(payload, childEnd, clusterUnits);
      }
      if (el.unknown) break;
      const next = payload + el.size;
      if (next <= cursor) break;
      cursor = next;
    }
  }

  async function walk(start: number, end: number, depth: number, children: BoxNode[] | null) {
    let offset = start;
    while (offset + 2 <= end && offset + 2 <= source.size) {
      abort(opts?.signal);
      const el = await headerAt(source, offset);
      if (!el) break;
      const headerSize = el.idLen + el.sizeLen;
      const payload = offset + headerSize;
      const elementEnd = el.unknown ? end : Math.min(source.size, payload + el.size);
      const name = NAME[el.id] ?? `0x${el.id.toString(16)}`;
      boxesSeen++;
      let node: BoxNode | null = null;
      if (children && TREE_IDS.has(el.id) && depth < 8) {
        node = {
          id: `${name}-${offset.toString(16)}`,
          kind: name,
          label: ebmlLabel(name),
          offset,
          size: el.unknown ? Math.max(0, elementEnd - offset) : headerSize + el.size,
          headerSize,
          children: [],
        };
        children.push(node);
      }
      if (boxesSeen < 8 || boxesSeen % 50 === 0) {
        const header = await readExact(source, offset, Math.min(12, headerSize));
        opts?.onProgress?.({
          phase: ebmlLabel(name),
          accountedBytes: Math.min(source.size, Math.max(offset, elementEnd)),
          totalBytes: source.size,
          boxesSeen,
          current: { kind: name, label: ebmlLabel(name), offset, size: node?.size ?? headerSize, header: Array.from(header) },
        });
      }

      if (el.id === ID.TrackEntry) {
        openTrack = {
          number: tracks.length + 1,
          type: 0,
          codecId: "",
          width: null,
          height: null,
          channels: null,
          sampleRate: null,
          bitDepth: null,
          defaultDurationNs: null,
          codecPrivate: null,
          timesNs: [],
          keyframes: [],
          laced: false,
        };
        tracks.push(openTrack);
        await walk(payload, elementEnd, depth + 1, node?.children ?? null);
        openTrack = null;
      } else if (el.id === ID.Cluster) {
        if (clusterCount === 0) firstCluster = offset;
        clusterCount++;
        await walkCluster(payload, elementEnd, null);
      } else if (
        el.id === ID.EBML || el.id === ID.Segment || el.id === ID.Info || el.id === ID.Tracks ||
        el.id === ID.Video || el.id === ID.Audio || el.id === ID.Cues || el.id === ID.SeekHead
      ) {
        await onElement(el.id, payload, el.size, el.unknown, elementEnd);
        await walk(payload, elementEnd, depth + 1, node?.children ?? children);
      } else {
        await onElement(el.id, payload, el.size, el.unknown, elementEnd);
      }

      if (el.unknown) {
        offset = elementEnd;
        if (offset <= start) break;
        break;
      }
      const next = payload + el.size;
      if (next <= offset) break;
      offset = next;
    }
  }

  await walk(0, source.size, 0, boxes);
  if (tracks.some((t) => t.laced)) notes.push("Laced blocks were counted as one timestamp each.");
  if (clusterCount > 0) {
    boxes.push({
      id: "clusters",
      kind: "Clusters",
      label: `Clusters × ${clusterCount}`,
      offset: firstCluster,
      size: Math.max(0, source.size - firstCluster),
      headerSize: 0,
      children: [],
    });
  }

  const durationSec = durationUnits != null ? (durationUnits * timecodeScale) / 1e9 : null;
  const video: VideoStream[] = [];
  const audio: AudioStream[] = [];
  const issues: Issue[] = [];
  let timing: MatroskaParse["timing"] = null;

  for (const track of tracks) {
    let codec = describeMatroskaCodec(track.codecId);
    if (track.codecId === "V_MPEG4/ISO/AVC" && track.codecPrivate) codec = describeAvc(track.codecPrivate, "avc1");
    if (track.codecId === "V_MPEGH/ISO/HEVC" && track.codecPrivate) codec = describeHevc(track.codecPrivate, "hvc1");
    if (track.type === 1) {
      const runs = deltas(track.timesNs);
      const frameCount = runs.reduce((s, r) => s + r.count, 0);
      const analysis = frameCount
        ? analyzeTiming({
            timescale: 1_000_000_000,
            declaredDurationTicks: durationSec != null ? Math.round(durationSec * 1e9) : null,
            runs,
            ctts: [],
            uniformSize: null,
            sizeTable: null,
            frameCount,
            syncSamples: track.keyframes,
            fileSize: source.size,
            dataStart: 0,
            trackKind: "video",
            skipSizeChecks: true,
          })
        : null;
      if (analysis) {
        notes.push(...analysis.notes);
        issues.push(...analysis.issues);
        timing ??= {
          frameCount: track.timesNs.length,
          nominalFps: analysis.nominalDelta ? 1e9 / analysis.nominalDelta : null,
          vfr: analysis.vfr,
          maxGopFrames: analysis.maxGopFrames,
        };
      }
      video.push({
        index: video.length,
        codecId: track.codecId || "unknown",
        codecName: codec.codecName,
        codecString: codec.codecString,
        profile: codec.profile,
        badge: codec.badge,
        width: track.width,
        height: track.height,
        bitDepth: codec.bitDepth ?? track.bitDepth,
        chroma: codec.chroma,
        scanType: "unknown",
        frameRate: track.defaultDurationNs ? 1e9 / track.defaultDurationNs : timing?.nominalFps ?? null,
        frameRateMode: analysis ? (analysis.vfr ? "vfr" : "cfr") : "unknown",
        durationSec,
        bitrate: null,
        frameCount: track.timesNs.length || null,
        language: null,
      });
    } else if (track.type === 2) {
      audio.push({
        index: audio.length,
        codecId: track.codecId || "unknown",
        codecName: codec.codecName,
        codecString: codec.codecString,
        profile: null,
        channels: track.channels,
        sampleRate: track.sampleRate != null ? Math.round(track.sampleRate) : null,
        bitDepth: track.bitDepth,
        bitrate: null,
        durationSec,
        language: null,
      });
    }
  }

  const webm = docType.toLowerCase() === "webm";
  return {
    container: webm ? "webm" : "mkv",
    containerLabel: webm ? "WebM" : "Matroska",
    durationSec,
    video,
    audio,
    boxes,
    issues,
    notes,
    timing,
  };
}

function deltas(times: number[]): { count: number; delta: number }[] {
  const runs: { count: number; delta: number }[] = [];
  for (let i = 1; i < times.length; i++) {
    const delta = Math.round(times[i] - times[i - 1]);
    const last = runs[runs.length - 1];
    if (last && last.delta === delta) last.count++;
    else runs.push({ count: 1, delta });
  }
  return runs;
}
