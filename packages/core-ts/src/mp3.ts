import { readExact, u32 } from "./bytes";
import type { AudioStream, ByteSource, Progress } from "./types";

const MPEG1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  0: [11025, 12000, 8000],
};

export interface Mp3Parse {
  audio: AudioStream[];
  durationSec: number | null;
  notes: string[];
}

export async function parseMp3(
  source: ByteSource,
  _fileName: string,
  opts?: { onProgress?: (p: Progress) => void },
): Promise<Mp3Parse> {
  const notes: string[] = [];
  let offset = 0;
  const head = await readExact(source, 0, Math.min(10, source.size));
  if (head.length >= 10 && head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
    const size = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
    offset = 10 + size;
    notes.push("ID3v2 tag skipped.");
  }
  const window = await readExact(source, offset, Math.min(4096, source.size - offset));
  let frameAt = -1;
  for (let i = 0; i + 4 <= window.length; i++) {
    if (window[i] === 0xff && (window[i + 1] & 0xe0) === 0xe0) {
      frameAt = i;
      break;
    }
  }
  if (frameAt < 0) {
    return { audio: [], durationSec: null, notes: ["No MPEG audio frame sync was found."] };
  }
  const h = u32(window, frameAt);
  const versionId = (h >> 19) & 3;
  const layer = (h >> 17) & 3;
  const bitrateIndex = (h >> 12) & 0xf;
  const sampleIndex = (h >> 10) & 3;
  const channelMode = (h >> 6) & 3;
  const rates = RATES[versionId] ?? RATES[3];
  const sampleRate = rates[sampleIndex] ?? 0;
  const table = versionId === 3 && layer === 1 ? MPEG1_L3 : MPEG2_L3;
  const kbps = table[bitrateIndex] ?? 0;
  const channels = channelMode === 3 ? 1 : 2;
  const layerName = layer === 1 ? "Layer III" : layer === 2 ? "Layer II" : layer === 3 ? "Layer I" : "audio";
  let durationSec: number | null = kbps > 0 ? ((source.size - offset) * 8) / (kbps * 1000) : null;
  const xingAt = frameAt + (channelMode === 3 ? 21 : 36);
  if (xingAt + 16 < window.length) {
    const tag = String.fromCharCode(window[xingAt], window[xingAt + 1], window[xingAt + 2], window[xingAt + 3]);
    if ((tag === "Xing" || tag === "Info") && (window[xingAt + 7] & 1)) {
      const frames = u32(window, xingAt + 8);
      const spf = versionId === 3 ? 1152 : 576;
      if (sampleRate && frames) durationSec = (frames * spf) / sampleRate;
      notes.push(tag === "Xing" ? "VBR Xing header found." : "Info header found.");
    }
  }
  opts?.onProgress?.({
    phase: "MPEG audio frame",
    accountedBytes: offset + frameAt + 4,
    totalBytes: source.size,
    boxesSeen: 1,
    current: {
      kind: "frame",
      label: "MPEG frame header",
      offset: offset + frameAt,
      size: 4,
      header: Array.from(window.subarray(frameAt, frameAt + 4)),
    },
  });
  const audio: AudioStream[] = [{
    index: 0,
    codecId: "mp3",
    codecName: `MPEG ${versionId === 3 ? "1" : "2"} ${layerName}`,
    codecString: "mp3",
    profile: layerName,
    channels,
    sampleRate: sampleRate || null,
    bitDepth: null,
    bitrate: kbps ? kbps * 1000 : null,
    durationSec,
    language: null,
  }];
  return { audio, durationSec, notes };
}
