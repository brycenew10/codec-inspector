import { fourcc, i32, readExact, u16, u32, u64 } from "./bytes";
import { audioFromFourcc, codecFromFourcc, describeAac, describeAv1, describeAvc, describeHevc, parseAudioSpecificConfig } from "./codecs";
import { isoLabel } from "./labels";
import { analyzeTiming } from "./timing";
import { thresholdInfo } from "./thresholds";
import type { CodecDesc as Codec } from "./codecs";
import type {
  AudioStream,
  BoxNode,
  ByteSource,
  EncodedSample,
  Issue,
  PcmInfo,
  Progress,
  VideoAccess,
  VideoStream,
} from "./types";

const CONTAINERS = new Set([
  "moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "udta", "mvex", "moof", "traf", "clip", "matt",
]);

const SKIP_PAYLOAD = new Set(["mdat", "free", "skip", "wide", "junk", "idat"]);

export interface Mp4Parse {
  reportParts: {
    container: "mp4" | "mov";
    containerLabel: string;
    durationSec: number | null;
    brands: string[];
    video: VideoStream[];
    audio: AudioStream[];
    boxes: BoxNode[];
    issues: Issue[];
    notes: string[];
    timing: {
      frameCount: number | null;
      nominalFps: number | null;
      vfr: boolean;
      maxGopFrames: number | null;
    } | null;
  };
  videoAccess: VideoAccess | null;
  pcm: PcmInfo | null;
}

interface Track {
  trackId: number | null;
  handler: string | null;
  timescale: number | null;
  durationTicks: number | null;
  language: string | null;
  width: number | null;
  height: number | null;
  codecId: string | null;
  codec: Codec | null;
  audioBitDepth: number | null;
  channels: number | null;
  sampleRate: number | null;
  runs: { count: number; delta: number }[];
  ctts: { count: number; offset: number }[];
  uniformSize: number | null;
  sizes: Uint32Array | null;
  frameCount: number;
  stssPresent: boolean;
  sync: number[];
  chunkOffsets: number[];
  stsc: { firstChunk: number; samplesPerChunk: number }[];
  description: Uint8Array | null;
  sampleBytes: number;
  editList: boolean;
  chunks: { firstSample: number; offset: number; count: number }[];
}

function newTrack(): Track {
  return {
    trackId: null,
    handler: null,
    timescale: null,
    durationTicks: null,
    language: null,
    width: null,
    height: null,
    codecId: null,
    codec: null,
    audioBitDepth: null,
    channels: null,
    sampleRate: null,
    runs: [],
    ctts: [],
    uniformSize: null,
    sizes: null,
    frameCount: 0,
    stssPresent: false,
    sync: [],
    chunkOffsets: [],
    stsc: [],
    description: null,
    sampleBytes: 0,
    editList: false,
    chunks: [],
  };
}

interface Ctx {
  source: ByteSource;
  fileName: string;
  signal?: AbortSignal;
  onProgress?: (p: Progress) => void;
  notes: string[];
  boxesSeen: number;
  lastProgress: number;
  movieTimescale: number | null;
  movieDuration: number | null;
  brands: string[];
  major: string | null;
  tracks: Track[];
  current: Track | null;
  fragmentRuns: Map<number, { count: number; delta: number }[]>;
  fragmentDefaults: Map<number, { duration: number; size: number }>;
}

function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) {
    const err = new Error("cancelled");
    err.name = "InspectAbort";
    throw err;
  }
}

function emit(ctx: Ctx, phase: string, accounted: number, current?: Progress["current"]) {
  const now = Date.now();
  if (current == null && now - ctx.lastProgress < 40 && accounted < ctx.source.size) return;
  ctx.lastProgress = now;
  ctx.onProgress?.({
    phase,
    accountedBytes: Math.min(ctx.source.size, accounted),
    totalBytes: ctx.source.size,
    boxesSeen: ctx.boxesSeen,
    current,
  });
}

async function readBoxHeader(ctx: Ctx, offset: number, end: number): Promise<{
  kind: string;
  size: number;
  headerSize: number;
  header: Uint8Array;
} | null> {
  if (offset + 8 > end || offset + 8 > ctx.source.size) return null;
  const available = Math.min(16, ctx.source.size - offset, end - offset);
  const header = await readExact(ctx.source, offset, available);
  const size32 = u32(header, 0);
  const kind = fourcc(header, 4);
  if (size32 === 1) {
    if (header.length < 16) return null;
    const size = u64(header, 8);
    return { kind, size, headerSize: 16, header };
  }
  if (size32 === 0) {
    return { kind, size: end - offset, headerSize: 8, header };
  }
  return { kind, size: size32, headerSize: 8, header };
}

function langOf(code: number): string | null {
  const a = ((code >> 10) & 31) + 0x60;
  const b = ((code >> 5) & 31) + 0x60;
  const c = (code & 31) + 0x60;
  const s = String.fromCharCode(a, b, c);
  if (!/^[a-z]{3}$/.test(s) || s === "und") return null;
  return s;
}

async function loadSmall(ctx: Ctx, start: number, end: number, limit = 32 * 1024 * 1024): Promise<Uint8Array | null> {
  const len = end - start;
  if (len < 0) return null;
  if (len > limit) {
    ctx.notes.push(`Skipped a metadata box of ${len} bytes at ${start} (over ${limit} bytes).`);
    return null;
  }
  if (end > ctx.source.size) return null;
  return readExact(ctx.source, start, len);
}

function parseMvhd(ctx: Ctx, data: Uint8Array) {
  if (data.length < 20) return;
  const version = data[0];
  if (version === 1) {
    if (data.length < 32) return;
    ctx.movieTimescale = u32(data, 20);
    ctx.movieDuration = u64(data, 24);
  } else {
    ctx.movieTimescale = u32(data, 12);
    ctx.movieDuration = u32(data, 16);
  }
}

function parseTkhd(track: Track, data: Uint8Array) {
  if (data.length < 20) return;
  const version = data[0];
  if (version === 1) {
    if (data.length < 92) return;
    track.trackId = u32(data, 20);
    track.width = u32(data, 88) / 65536;
    track.height = u32(data, 92) / 65536;
  } else {
    if (data.length < 84) return;
    track.trackId = u32(data, 12);
    track.width = u32(data, 76) / 65536;
    track.height = u32(data, 80) / 65536;
  }
  if (track.width === 0) track.width = null;
  if (track.height === 0) track.height = null;
}

function parseMdhd(track: Track, data: Uint8Array) {
  if (data.length < 20) return;
  const version = data[0];
  if (version === 1) {
    if (data.length < 34) return;
    track.timescale = u32(data, 20);
    track.durationTicks = u64(data, 24);
    track.language = langOf(u16(data, 32));
  } else {
    track.timescale = u32(data, 12);
    track.durationTicks = u32(data, 16);
    if (data.length >= 22) track.language = langOf(u16(data, 20));
  }
}

function parseHdlr(track: Track, data: Uint8Array) {
  if (data.length < 12) return;
  track.handler = fourcc(data, 8);
}

function parseStts(track: Track, data: Uint8Array) {
  if (data.length < 8) return;
  const count = u32(data, 4);
  const runs: { count: number; delta: number }[] = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 8;
    if (o + 8 > data.length) break;
    runs.push({ count: u32(data, o), delta: u32(data, o + 4) });
  }
  track.runs = runs;
}

function parseCtts(track: Track, data: Uint8Array) {
  if (data.length < 8) return;
  const count = u32(data, 4);
  const runs: { count: number; offset: number }[] = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 8;
    if (o + 8 > data.length) break;
    runs.push({ count: u32(data, o), offset: i32(data, o + 4) });
  }
  track.ctts = runs;
}

function parseStss(track: Track, data: Uint8Array) {
  track.stssPresent = true;
  if (data.length < 8) return;
  const count = u32(data, 4);
  const sync: number[] = [];
  const cap = Math.min(count, 2_000_000);
  for (let i = 0; i < cap; i++) {
    const o = 8 + i * 4;
    if (o + 4 > data.length) break;
    sync.push(u32(data, o));
  }
  track.sync = sync;
}

function parseStsc(track: Track, data: Uint8Array) {
  if (data.length < 8) return;
  const count = u32(data, 4);
  const rows: { firstChunk: number; samplesPerChunk: number }[] = [];
  for (let i = 0; i < count; i++) {
    const o = 8 + i * 12;
    if (o + 12 > data.length) break;
    rows.push({ firstChunk: u32(data, o), samplesPerChunk: u32(data, o + 4) });
  }
  track.stsc = rows;
}

function parseStsz(track: Track, data: Uint8Array) {
  if (data.length < 12) return;
  const sampleSize = u32(data, 4);
  const count = u32(data, 8);
  track.frameCount = count;
  if (sampleSize !== 0) {
    track.uniformSize = sampleSize;
    track.sampleBytes = sampleSize * count;
    return;
  }
  const cap = Math.min(count, 5_000_000);
  const sizes = new Uint32Array(cap);
  let sum = 0;
  for (let i = 0; i < cap; i++) {
    const o = 12 + i * 4;
    if (o + 4 > data.length) break;
    const sz = u32(data, o);
    sizes[i] = sz;
    sum += sz;
  }
  track.sizes = sizes;
  track.sampleBytes = sum;
  if (count > cap) {
    track.frameCount = cap;
  }
}

function parseStco(track: Track, data: Uint8Array, wide: boolean) {
  if (data.length < 8) return;
  const count = u32(data, 4);
  const offsets: number[] = [];
  const cap = Math.min(count, 5_000_000);
  for (let i = 0; i < cap; i++) {
    if (wide) {
      const o = 8 + i * 8;
      if (o + 8 > data.length) break;
      offsets.push(u64(data, o));
    } else {
      const o = 8 + i * 4;
      if (o + 4 > data.length) break;
      offsets.push(u32(data, o));
    }
  }
  track.chunkOffsets = offsets;
}

function parseFiel(codec: Codec, data: Uint8Array): Codec {
  // fullbox? fiel is not always a fullbox. Apple fiel is 2 bytes: fields, detail.
  const payload = data.length >= 4 && data[0] === 0 ? data.subarray(4) : data;
  if (payload.length < 1) return codec;
  const fields = payload[0];
  if (fields === 1) return { ...codec, scanType: "progressive" };
  if (fields === 2) return { ...codec, scanType: "interlaced" };
  return codec;
}

function walkDescriptors(data: Uint8Array, start: number): { objectType: number | null; asc: Uint8Array | null } {
  let objectType: number | null = null;
  let asc: Uint8Array | null = null;
  const readLen = (at: number) => {
    let len = 0;
    let n = at;
    for (let k = 0; k < 4 && n < data.length; k++) {
      const b = data[n++];
      len = (len << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return { len, next: n };
  };
  const visit = (tag: number, bodyStart: number, bodyEnd: number) => {
    if (tag === 0x04 && bodyEnd - bodyStart >= 13) {
      objectType = data[bodyStart];
      const dsi = bodyStart + 13;
      if (dsi < bodyEnd && data[dsi] === 0x05) {
        const l = readLen(dsi + 1);
        const end = Math.min(bodyEnd, l.next + l.len);
        asc = data.subarray(l.next, end);
      }
    }
    if (tag === 0x03 || tag === 0x04) {
      let i = bodyStart;
      if (tag === 0x03) i += 3;
      if (tag === 0x04) i += 13;
      while (i + 2 <= bodyEnd) {
        const child = data[i];
        if (child < 0x01 || child > 0x20) break;
        const l = readLen(i + 1);
        const cEnd = Math.min(bodyEnd, l.next + l.len);
        visit(child, l.next, cEnd);
        i = cEnd;
      }
    }
  };
  if (start < data.length) {
    const tag = data[start];
    const l = readLen(start + 1);
    visit(tag, l.next, Math.min(data.length, l.next + l.len));
  }
  return { objectType, asc };
}

function applySampleEntry(track: Track, entry: Uint8Array) {
  if (entry.length < 8) return;
  const format = fourcc(entry, 4);
  track.codecId = format;
  const handler = track.handler;
  const isAudio = handler === "soun" || ["mp4a", "sowt", "twos", "lpcm", "in24", "in32", "fl32", "fl64", "ac-3", "ec-3", "Opus", "alac", ".mp3"].includes(format);
  const isVideo = !isAudio;
  if (isVideo && entry.length >= 86) {
    track.width = u16(entry, 32) || track.width;
    track.height = u16(entry, 34) || track.height;
  }
  if (isAudio && entry.length >= 36) {
    const version = u16(entry, 16);
    const childAt = version === 1 ? 52 : version === 2 ? 72 : 36;
    track.channels = u16(entry, 24) || track.channels;
    const sampleSize = u16(entry, 26);
    if (sampleSize) track.audioBitDepth = sampleSize;
    const rate = u32(entry, 32);
    if (rate) track.sampleRate = rate / 65536;
    parseSampleChildren(track, entry.subarray(Math.min(childAt, entry.length)), true);
    if (!track.codec) {
      const audio = audioFromFourcc(format);
      track.codec = {
        codecName: audio.codecName,
        profile: null,
        badge: "neutral",
        bitDepth: audio.bitDepth ?? track.audioBitDepth,
        chroma: null,
        codecString: audio.codecString,
        scanType: "unknown",
      };
      if (audio.bitDepth && !track.audioBitDepth) track.audioBitDepth = audio.bitDepth;
    }
    return;
  }
  let codec = codecFromFourcc(format);
  parseSampleChildren(track, entry.subarray(Math.min(86, entry.length)), false, (next) => {
    codec = next;
  });
  // children parser updates via callback when it sees avcC etc. If callback not used, scan boxes.
  track.codec = codec;
}

function parseSampleChildren(
  track: Track,
  data: Uint8Array,
  audio: boolean,
  onCodec?: (c: Codec) => void,
) {
  let offset = 0;
  let codec = track.codec ?? codecFromFourcc(track.codecId ?? "    ");
  while (offset + 8 <= data.length) {
    const size = u32(data, offset);
    const kind = fourcc(data, offset + 4);
    if (size < 8 || offset + size > data.length) break;
    const payload = data.subarray(offset + 8, offset + size);
    if (kind === "avcC") {
      codec = describeAvc(payload, track.codecId ?? "avc1");
      track.description = payload.slice();
    } else if (kind === "hvcC") {
      codec = describeHevc(payload, track.codecId ?? "hvc1");
      track.description = payload.slice();
    } else if (kind === "av1C") {
      codec = describeAv1(payload);
      track.description = payload.slice();
    } else if (kind === "fiel") {
      codec = parseFiel(codec, payload);
    } else if (kind === "esds" || kind === "wave") {
      const body = kind === "wave" ? payload : payload;
      const found = walkDescriptors(body, kind === "esds" ? 4 : 0);
      if (audio || track.handler === "soun" || track.codecId === "mp4a") {
        if (found.objectType === 0x40 || found.objectType === 0x67 || found.objectType === 0x69) {
          const asc = found.asc ? parseAudioSpecificConfig(found.asc) : null;
          const aac = describeAac(asc?.aot ?? null);
          codec = {
            codecName: aac.codecName,
            profile: aac.profile,
            badge: "neutral",
            bitDepth: null,
            chroma: null,
            codecString: aac.codecString,
            scanType: "unknown",
          };
          if (asc?.sampleRate) track.sampleRate = asc.sampleRate;
          if (asc?.channels) track.channels = asc.channels;
        }
      }
    } else if (kind === "esds") {
      /* handled */
    }
    if (onCodec) onCodec(codec);
    track.codec = codec;
    offset += size;
  }
  track.codec = codec;
}

function buildChunks(track: Track) {
  const chunks: { firstSample: number; offset: number; count: number }[] = [];
  if (track.chunkOffsets.length === 0) {
    track.chunks = chunks;
    return;
  }
  let sample = 0;
  let stscIndex = 0;
  for (let c = 0; c < track.chunkOffsets.length; c++) {
    const chunkNo = c + 1;
    while (stscIndex + 1 < track.stsc.length && track.stsc[stscIndex + 1].firstChunk <= chunkNo) stscIndex++;
    const count = track.stsc[stscIndex]?.samplesPerChunk ?? 1;
    chunks.push({ firstSample: sample, offset: track.chunkOffsets[c], count });
    sample += count;
  }
  track.chunks = chunks;
}

function sampleSize(track: Track, index: number): number {
  if (track.uniformSize != null) return track.uniformSize;
  if (track.sizes && index < track.sizes.length) return track.sizes[index];
  return 0;
}

function locate(track: Track, index: number): { offset: number; size: number } | null {
  const chunks = track.chunks;
  if (chunks.length === 0 || index < 0) return null;
  let lo = 0;
  let hi = chunks.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (chunks[mid].firstSample <= index) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (found < 0) return null;
  const chunk = chunks[found];
  const local = index - chunk.firstSample;
  if (local < 0 || local >= chunk.count) return null;
  let offset = chunk.offset;
  if (track.uniformSize != null) offset += local * track.uniformSize;
  else {
    for (let i = 0; i < local; i++) offset += sampleSize(track, chunk.firstSample + i);
  }
  return { offset, size: sampleSize(track, index) };
}

function dtsOf(track: Track, index: number): { dts: number; duration: number } {
  let left = index;
  let dts = 0;
  for (const run of track.runs) {
    if (left < run.count) return { dts: dts + left * run.delta, duration: run.delta };
    left -= run.count;
    dts += run.count * run.delta;
  }
  return { dts, duration: 0 };
}

function makeVideoAccess(ctx: Ctx, track: Track, codecString: string): VideoAccess | null {
  if (!track.width || !track.height || !track.timescale || track.frameCount <= 0) return null;
  const durationSec = track.durationTicks != null ? track.durationTicks / track.timescale : null;
  return {
    codec: codecString,
    description: track.description,
    width: Math.round(track.width),
    height: Math.round(track.height),
    timescale: track.timescale,
    frameCount: track.frameCount,
    durationSec: durationSec ?? 0,
    codecId: track.codecId ?? "",
    badge: track.codec?.badge ?? "neutral",
    sampleIndexAt(timeSec: number) {
      const target = timeSec * (track.timescale ?? 1);
      let lo = 0;
      let hi = track.frameCount - 1;
      let ans = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const dts = dtsOf(track, mid).dts;
        if (dts <= target) {
          ans = mid;
          lo = mid + 1;
        } else hi = mid - 1;
      }
      return ans;
    },
    previousKey(index: number) {
      if (!track.stssPresent) return index;
      const frame = index + 1;
      let best = track.sync[0] ? track.sync[0] - 1 : 0;
      for (const s of track.sync) {
        if (s <= frame) best = s - 1;
        else break;
      }
      return Math.max(0, best);
    },
    async getSample(index: number): Promise<EncodedSample | null> {
      if (index < 0 || index >= track.frameCount) return null;
      const loc = locate(track, index);
      if (!loc || loc.size <= 0) return null;
      if (loc.offset < 0 || loc.offset + loc.size > ctx.source.size) return null;
      const data = await readExact(ctx.source, loc.offset, loc.size);
      const { dts, duration } = dtsOf(track, index);
      const ts = track.timescale ?? 1;
      const key = !track.stssPresent || track.sync.includes(index + 1);
      return {
        data,
        timestampUs: Math.round((dts / ts) * 1_000_000),
        durationUs: Math.round((duration / ts) * 1_000_000),
        key,
        offset: loc.offset,
        size: loc.size,
      };
    },
  };
}

function finalizeTrack(ctx: Ctx, track: Track, video: VideoStream[], audio: AudioStream[], issues: Issue[]) {
  buildChunks(track);
  const timescale = track.timescale ?? ctx.movieTimescale ?? 0;
  const audioIds = new Set(["mp4a", "sowt", "twos", "lpcm", "in24", "in32", "fl32", "fl64", "ac-3", "ec-3", "Opus", "alac", ".mp3", "ulaw", "alaw"]);
  const asAudio = track.handler === "soun" || (track.handler !== "vide" && !!track.codecId && audioIds.has(track.codecId));
  const asVideo = !asAudio && (track.handler === "vide" || (track.width ?? 0) > 0);

  if (track.editList && !ctx.notes.some((n) => n.startsWith("A track has an edit list"))) {
    ctx.notes.push("A track has an edit list. Timestamps are media times; the edit list is not applied.");
  }

  let analysis = null;
  if (timescale > 0 && track.runs.length && track.frameCount > 0) {
    const declared = track.durationTicks;
    analysis = analyzeTiming({
      timescale,
      declaredDurationTicks: declared,
      runs: track.runs,
      ctts: track.ctts,
      uniformSize: null,
      sizeTable: null,
      frameCount: track.frameCount,
      syncSamples: asVideo ? (track.stssPresent ? track.sync : null) : null,
      fileSize: ctx.source.size,
      dataStart: 0,
      trackKind: asVideo ? "video" : "audio",
      skipSizeChecks: true,
    });
    ctx.notes.push(...analysis.notes);
    for (const issue of analysis.issues) {
      const loc = issue.sampleIndex != null ? locate(track, issue.sampleIndex) : null;
      issues.push({
        ...issue,
        id: `${asVideo ? "v" : "a"}${video.length + audio.length}-${issue.id}`,
        byteOffset: loc?.offset ?? issue.byteOffset,
      });
    }
  }

  // Extent check with real chunk offsets.
  if (track.chunks.length && track.frameCount > 0 && (track.uniformSize != null || track.sizes)) {
    let sampleIndex = 0;
    let truncated = false;
    for (const chunk of track.chunks) {
      let pos = chunk.offset;
      for (let s = 0; s < chunk.count && sampleIndex < track.frameCount; s++, sampleIndex++) {
        const size = sampleSize(track, sampleIndex);
        const time = timescale ? dtsOf(track, sampleIndex).dts / timescale : 0;
        if (size === 0) {
          issues.push({
            id: `zero-${sampleIndex}`,
            kind: "zero-size-sample",
            severity: "error",
            pass: 1,
            timestampSec: time,
            frameNumber: sampleIndex + 1,
            description: `Frame ${sampleIndex + 1} has a sample size of 0.`,
            byteOffset: pos,
            sampleIndex,
          });
        } else if (pos + size > ctx.source.size) {
          issues.push({
            id: `trunc-sample-${sampleIndex}`,
            kind: "truncated-sample",
            severity: "error",
            pass: 1,
            timestampSec: time,
            frameNumber: sampleIndex + 1,
            description: `Frame ${sampleIndex + 1} at byte ${pos} extends past the end of the file (${ctx.source.size} bytes).`,
            byteOffset: pos,
            sampleIndex,
          });
          issues.push({
            id: `trunc-file-${sampleIndex}`,
            kind: "truncated-file",
            severity: "error",
            pass: 1,
            timestampSec: time,
            frameNumber: sampleIndex + 1,
            description: `Sample data runs past the end of the file, starting at frame ${sampleIndex + 1}. The file looks truncated or the index is longer than the media.`,
            byteOffset: pos,
            sampleIndex,
          });
          truncated = true;
          break;
        } else pos += size;
      }
      if (truncated) break;
    }
  }

  const durationSec = track.durationTicks != null && timescale ? track.durationTicks / timescale : analysis ? analysis.durationTicks / timescale : null;
  const nominalFps = analysis?.nominalDelta && timescale ? timescale / analysis.nominalDelta : null;
  const bitrate = durationSec && track.sampleBytes > 0 ? (track.sampleBytes * 8) / durationSec : null;
  const codec = track.codec ?? codecFromFourcc(track.codecId ?? "    ");

  if (asVideo) {
    video.push({
      index: video.length,
      codecId: track.codecId ?? "unknown",
      codecName: codec.codecName,
      codecString: codec.codecString,
      profile: codec.profile,
      badge: codec.badge,
      width: track.width != null ? Math.round(track.width) : null,
      height: track.height != null ? Math.round(track.height) : null,
      bitDepth: codec.bitDepth,
      chroma: codec.chroma,
      scanType: codec.scanType,
      frameRate: nominalFps,
      frameRateMode: analysis ? (analysis.vfr ? "vfr" : "cfr") : "unknown",
      durationSec,
      bitrate,
      frameCount: track.frameCount || analysis?.frameCount || null,
      language: track.language,
    });
  } else if (asAudio) {
    audio.push({
      index: audio.length,
      codecId: track.codecId ?? "unknown",
      codecName: codec.codecName,
      codecString: codec.codecString,
      profile: codec.profile,
      channels: track.channels,
      sampleRate: track.sampleRate,
      bitDepth: track.audioBitDepth ?? codec.bitDepth,
      bitrate,
      durationSec,
      language: track.language,
    });
  }
  return { analysis, asVideo };
}

export async function parseMp4(
  source: ByteSource,
  fileName: string,
  opts?: { signal?: AbortSignal; onProgress?: (p: Progress) => void },
): Promise<Mp4Parse> {
  const ctx: Ctx = {
    source,
    fileName,
    signal: opts?.signal,
    onProgress: opts?.onProgress,
    notes: [],
    boxesSeen: 0,
    lastProgress: 0,
    movieTimescale: null,
    movieDuration: null,
    brands: [],
    major: null,
    tracks: [],
    current: null,
    fragmentRuns: new Map(),
    fragmentDefaults: new Map(),
  };
  const roots: BoxNode[] = [];
  await walk(ctx, 0, source.size, 0, roots, null);
  emit(ctx, "Indexed container", source.size);

  const video: VideoStream[] = [];
  const audio: AudioStream[] = [];
  const issues: Issue[] = [];
  let timing: Mp4Parse["reportParts"]["timing"] = null;
  let access: VideoAccess | null = null;
  for (const track of ctx.tracks) {
    const result = finalizeTrack(ctx, track, video, audio, issues);
    if (result.asVideo && timing == null && result.analysis) {
      timing = {
        frameCount: result.analysis.frameCount,
        nominalFps: result.analysis.nominalDelta && track.timescale ? track.timescale / result.analysis.nominalDelta : null,
        vfr: result.analysis.vfr,
        maxGopFrames: result.analysis.maxGopFrames,
      };
      const codecString = track.codec?.codecString;
      if (codecString && (track.codec?.badge === "h264" || track.codec?.badge === "hevc" || track.codec?.badge === "av1")) {
        access = makeVideoAccess(ctx, track, codecString);
      }
    }
  }

  const isMov = ctx.major === "qt  " || ctx.brands.includes("qt  ");
  let durationSec: number | null = null;
  if (ctx.movieDuration != null && ctx.movieTimescale) durationSec = ctx.movieDuration / ctx.movieTimescale;
  if (durationSec == null) {
    const ds = [...video, ...audio].map((s) => s.durationSec).filter((n): n is number => n != null);
    if (ds.length) durationSec = Math.max(...ds);
  }

  return {
    reportParts: {
      container: isMov ? "mov" : "mp4",
      containerLabel: isMov ? "QuickTime MOV" : "MP4",
      durationSec,
      brands: ctx.brands,
      video,
      audio,
      boxes: roots,
      issues,
      notes: ctx.notes,
      timing,
    },
    videoAccess: access,
    pcm: null,
  };
}

async function walk(ctx: Ctx, start: number, end: number, depth: number, children: BoxNode[], track: Track | null) {
  if (depth > 24) return;
  let offset = start;
  while (offset + 8 <= end && offset + 8 <= ctx.source.size) {
    checkAbort(ctx.signal);
    const header = await readBoxHeader(ctx, offset, end);
    if (!header) break;
    if (!Number.isFinite(header.size) || header.size < header.headerSize) {
      ctx.notes.push(`Stopped at offset ${offset}: box “${header.kind}” has an invalid size.`);
      break;
    }
    const boxEnd = Math.min(ctx.source.size, offset + header.size);
    const node: BoxNode = {
      id: `${header.kind}-${offset.toString(16)}`,
      kind: header.kind,
      label: isoLabel(header.kind),
      offset,
      size: header.size,
      headerSize: header.headerSize,
      children: [],
    };
    children.push(node);
    ctx.boxesSeen++;
    const headerBytes = Array.from(header.header.subarray(0, header.headerSize));
    emit(ctx, isoLabel(header.kind), boxEnd, {
      kind: header.kind,
      label: node.label,
      offset,
      size: header.size,
      header: headerBytes,
    });

    const payloadStart = offset + header.headerSize;
    if (header.kind === "ftyp") {
      const data = await loadSmall(ctx, payloadStart, boxEnd, 1024);
      if (data && data.length >= 4) {
        ctx.major = fourcc(data, 0);
        ctx.brands = [ctx.major];
        for (let i = 8; i + 4 <= data.length; i += 4) ctx.brands.push(fourcc(data, i));
      }
    } else if (header.kind === "mvhd") {
      const data = await loadSmall(ctx, payloadStart, boxEnd, 256);
      if (data) parseMvhd(ctx, data);
    } else if (header.kind === "trak") {
      const child = newTrack();
      ctx.tracks.push(child);
      await walk(ctx, payloadStart, boxEnd, depth + 1, node.children, child);
    } else if (header.kind === "meta") {
      await walk(ctx, payloadStart + 4, boxEnd, depth + 1, node.children, track);
    } else if (CONTAINERS.has(header.kind)) {
      await walk(ctx, payloadStart, boxEnd, depth + 1, node.children, track);
    } else if (track && !SKIP_PAYLOAD.has(header.kind)) {
      await parseLeaf(ctx, track, header.kind, payloadStart, boxEnd);
    } else if (!track && header.kind === "moof") {
      await walk(ctx, payloadStart, boxEnd, depth + 1, node.children, null);
    }

    const advance = header.size;
    if (advance <= 0) break;
    offset += advance;
    if (offset > end) break;
  }
}

async function parseLeaf(ctx: Ctx, track: Track, kind: string, start: number, end: number) {
  if (kind === "tkhd") {
    const data = await loadSmall(ctx, start, end, 512);
    if (data) parseTkhd(track, data);
  } else if (kind === "mdhd") {
    const data = await loadSmall(ctx, start, end, 256);
    if (data) parseMdhd(track, data);
  } else if (kind === "hdlr") {
    const data = await loadSmall(ctx, start, end, 1024);
    if (data) parseHdlr(track, data);
  } else if (kind === "elst") {
    track.editList = true;
  } else if (kind === "stsd") {
    const data = await loadSmall(ctx, start, end, 1_000_000);
    if (data && data.length >= 8) {
      const count = u32(data, 4);
      let o = 8;
      for (let i = 0; i < count && o + 8 <= data.length; i++) {
        const size = u32(data, o);
        if (size < 8 || o + size > data.length) break;
        applySampleEntry(track, data.subarray(o, o + size));
        o += size;
      }
    }
  } else if (kind === "stts") {
    const data = await loadSmall(ctx, start, end);
    if (data) parseStts(track, data);
  } else if (kind === "ctts") {
    const data = await loadSmall(ctx, start, end);
    if (data) parseCtts(track, data);
  } else if (kind === "stss") {
    const data = await loadSmall(ctx, start, end);
    if (data) parseStss(track, data);
  } else if (kind === "stsc") {
    const data = await loadSmall(ctx, start, end);
    if (data) parseStsc(track, data);
  } else if (kind === "stsz" || kind === "stz2") {
    const data = await loadSmall(ctx, start, end);
    if (data && kind === "stsz") parseStsz(track, data);
    if (kind === "stz2") ctx.notes.push("Compact sample sizes (stz2) were seen. Per-sample sizes may be incomplete.");
  } else if (kind === "stco" || kind === "co64") {
    const data = await loadSmall(ctx, start, end);
    if (data) parseStco(track, data, kind === "co64");
  } else if ((kind === "trun" || kind === "tfhd") && !ctx.notes.some((n) => n.startsWith("Fragmented MP4"))) {
    ctx.notes.push("Fragmented MP4 boxes are present. Timing uses the movie sample tables when they exist.");
  }
}
