import { BitReader, stripEmulationPrevention, u16 } from "./bytes";
import type { Badge, ScanType } from "./types";

export interface CodecDesc {
  codecName: string;
  profile: string | null;
  badge: Badge;
  bitDepth: number | null;
  chroma: string | null;
  codecString: string | null;
  scanType: ScanType;
}

const NEUTRAL: CodecDesc = {
  codecName: "Unknown",
  profile: null,
  badge: "neutral",
  bitDepth: null,
  chroma: null,
  codecString: null,
  scanType: "unknown",
};

function desc(partial: Partial<CodecDesc> & Pick<CodecDesc, "codecName" | "badge">): CodecDesc {
  return { ...NEUTRAL, scanType: "unknown", codecString: null, ...partial };
}

const PRORES: Record<string, CodecDesc> = {
  apch: desc({ codecName: "Apple ProRes 422 HQ", profile: "422 HQ", badge: "prores", bitDepth: 10, chroma: "4:2:2" }),
  apcn: desc({ codecName: "Apple ProRes 422", profile: "422", badge: "prores", bitDepth: 10, chroma: "4:2:2" }),
  apcs: desc({ codecName: "Apple ProRes 422 LT", profile: "422 LT", badge: "prores", bitDepth: 10, chroma: "4:2:2" }),
  apco: desc({ codecName: "Apple ProRes 422 Proxy", profile: "422 Proxy", badge: "prores", bitDepth: 10, chroma: "4:2:2" }),
  ap4h: desc({ codecName: "Apple ProRes 4444", profile: "4444", badge: "prores", bitDepth: 12, chroma: "4:4:4" }),
  ap4x: desc({ codecName: "Apple ProRes 4444 XQ", profile: "4444 XQ", badge: "prores", bitDepth: 12, chroma: "4:4:4" }),
};

const HAP: Record<string, string> = {
  Hap1: "HAP",
  Hap5: "HAP Q",
  HapY: "HAP Alpha",
  HapA: "HAP Alpha",
  HapM: "HAP Q Alpha",
};

const H264_PROFILES: Record<number, { name: string; bitDepth: number | null; chroma: string | null }> = {
  66: { name: "Baseline", bitDepth: 8, chroma: "4:2:0" },
  77: { name: "Main", bitDepth: 8, chroma: "4:2:0" },
  88: { name: "Extended", bitDepth: 8, chroma: "4:2:0" },
  100: { name: "High", bitDepth: 8, chroma: "4:2:0" },
  110: { name: "High 10", bitDepth: 10, chroma: "4:2:0" },
  122: { name: "High 4:2:2", bitDepth: 10, chroma: "4:2:2" },
  144: { name: "High 4:4:4", bitDepth: 8, chroma: "4:4:4" },
  244: { name: "High 4:4:4 Predictive", bitDepth: 8, chroma: "4:4:4" },
};

export function levelLabel(levelIdc: number): string {
  return `${Math.floor(levelIdc / 10)}.${levelIdc % 10}`;
}

export function hevcLevelLabel(levelIdc: number): string {
  const major = Math.floor(levelIdc / 30);
  const minor = Math.round((levelIdc % 30) / 3);
  return `${major}.${minor}`;
}

function hex2(n: number): string {
  return n.toString(16).padStart(2, "0").toUpperCase();
}

export function codecFromFourcc(fourcc: string): CodecDesc {
  if (PRORES[fourcc]) return { ...PRORES[fourcc], codecString: fourcc };
  if (HAP[fourcc]) {
    return desc({
      codecName: HAP[fourcc],
      profile: HAP[fourcc],
      badge: "hap",
      codecString: fourcc,
    });
  }
  if (fourcc === "nclc" || fourcc === "NCLC") {
    return desc({ codecName: "NotchLC", profile: "NotchLC", badge: "notchlc", codecString: fourcc });
  }
  const lower = fourcc.toLowerCase();
  if (lower === "dxdi" || lower === "dxd3" || fourcc === "DXV1" || fourcc === "DXV ") {
    return desc({ codecName: "Resolume DXV", profile: fourcc.trim(), badge: "neutral", codecString: fourcc });
  }
  if (fourcc === "avc1" || fourcc === "avc3" || fourcc === "avc4") {
    return desc({ codecName: "H.264", profile: null, badge: "h264", codecString: fourcc });
  }
  if (fourcc === "hvc1" || fourcc === "hev1" || fourcc === "dvh1" || fourcc === "dvhe") {
    return desc({ codecName: "HEVC", profile: null, badge: "hevc", codecString: fourcc });
  }
  if (fourcc === "av01") return desc({ codecName: "AV1", profile: null, badge: "av1", codecString: "av01" });
  if (fourcc === "vp08" || fourcc === "VP80") return desc({ codecName: "VP8", badge: "neutral", codecString: fourcc });
  if (fourcc === "vp09" || fourcc === "VP90") return desc({ codecName: "VP9", badge: "neutral", codecString: fourcc });
  if (fourcc === "AVdn") return desc({ codecName: "DNxHD", badge: "neutral", codecString: fourcc });
  if (fourcc === "AVdh") return desc({ codecName: "DNxHR", badge: "neutral", codecString: fourcc });
  if (fourcc === "mjpg" || fourcc === "MJPG" || fourcc === "jpeg") {
    return desc({ codecName: "Motion JPEG", badge: "neutral", codecString: fourcc });
  }
  if (fourcc === "apch") return { ...PRORES.apch };
  const printable = /^[\x20-\x7e]{4}$/.test(fourcc);
  return desc({
    codecName: printable ? fourcc.trim() || "Unknown" : "Unknown",
    badge: "neutral",
    codecString: printable ? fourcc : null,
  });
}

export function describeAvc(payload: Uint8Array, fourcc = "avc1"): CodecDesc {
  const base = codecFromFourcc(fourcc);
  if (payload.length < 4 || payload[0] !== 1) return base;
  const profileIdc = payload[1];
  const compat = payload[2];
  const level = payload[3];
  const known = H264_PROFILES[profileIdc];
  const profileName = known?.name ?? `profile ${profileIdc}`;
  const codecString = `${fourcc}.${hex2(profileIdc)}${hex2(compat)}${hex2(level)}`;
  let bitDepth = known?.bitDepth ?? null;
  let chroma = known?.chroma ?? null;
  let scanType: ScanType = "unknown";
  const sps = readFirstSps(payload);
  if (sps) {
    const parsed = parseSps(sps);
    if (parsed) {
      if (parsed.bitDepth != null) bitDepth = parsed.bitDepth;
      if (parsed.chroma) chroma = parsed.chroma;
      if (parsed.scanType) scanType = parsed.scanType;
    }
  }
  return desc({
    codecName: `H.264 ${profileName}@L${levelLabel(level)}`,
    profile: `${profileName}@L${levelLabel(level)}`,
    badge: "h264",
    bitDepth,
    chroma,
    codecString,
    scanType,
  });
}

function readFirstSps(payload: Uint8Array): Uint8Array | null {
  if (payload.length < 8) return null;
  const n = payload[5] & 0x1f;
  if (n < 1) return null;
  const len = u16(payload, 6);
  if (8 + len > payload.length) return null;
  return payload.subarray(8, 8 + len);
}

function parseSps(nal: Uint8Array): { bitDepth: number | null; chroma: string | null; scanType: ScanType | null } | null {
  try {
    const rbsp = stripEmulationPrevention(nal);
    if (rbsp.length < 4) return null;
    const br = new BitReader(rbsp.subarray(1));
    const profileIdc = br.bits(8);
    if (profileIdc == null) return null;
    if (br.bits(8) == null) return null;
    if (br.bits(8) == null) return null;
    if (br.ue() == null) return null;
    let chroma: string | null = null;
    let bitDepth: number | null = null;
    const high = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profileIdc);
    if (high) {
      const chromaIdc = br.ue();
      if (chromaIdc == null) return null;
      if (chromaIdc === 3 && br.bit1() == null) return null;
      const luma = br.ue();
      const chromaBits = br.ue();
      if (luma == null || chromaBits == null) return null;
      bitDepth = luma + 8;
      chroma = chromaIdc === 0 ? "4:0:0" : chromaIdc === 1 ? "4:2:0" : chromaIdc === 2 ? "4:2:2" : chromaIdc === 3 ? "4:4:4" : null;
      if (br.bit1() == null) return null;
      const scaling = br.bit1();
      if (scaling == null) return null;
      if (scaling === 1) {
        const count = chromaIdc === 3 ? 12 : 8;
        for (let i = 0; i < count; i++) {
          const flag = br.bit1();
          if (flag == null) return null;
          if (flag === 1 && !skipScalingList(br, i < 6 ? 16 : 64)) return null;
        }
      }
    }
    if (br.ue() == null) return null;
    const poc = br.ue();
    if (poc == null) return null;
    if (poc === 0) {
      if (br.ue() == null) return null;
    } else if (poc === 1) {
      if (br.bit1() == null || br.se() == null || br.se() == null) return null;
      const n = br.ue();
      if (n == null) return null;
      for (let i = 0; i < n; i++) if (br.se() == null) return null;
    }
    if (br.ue() == null || br.bit1() == null || br.ue() == null || br.ue() == null) return null;
    const frameMbsOnly = br.bit1();
    if (frameMbsOnly == null) return { bitDepth, chroma, scanType: null };
    return {
      bitDepth,
      chroma,
      scanType: frameMbsOnly === 1 ? "progressive" : "interlaced",
    };
  } catch {
    return null;
  }
}

function skipScalingList(br: BitReader, size: number): boolean {
  let last = 8;
  let next = 8;
  for (let i = 0; i < size; i++) {
    if (next !== 0) {
      const delta = br.se();
      if (delta == null) return false;
      next = (last + delta + 256) % 256;
    }
    last = next === 0 ? last : next;
  }
  return true;
}

const HEVC_PROFILES: Record<number, string> = {
  1: "Main",
  2: "Main 10",
  3: "Main Still Picture",
  4: "Range Extensions",
};

export function describeHevc(payload: Uint8Array, fourcc = "hvc1"): CodecDesc {
  const base = codecFromFourcc(fourcc);
  if (payload.length < 13 || payload[0] !== 1) return base;
  const profileIdc = payload[1] & 0x1f;
  const levelIdc = payload[12];
  const profile = HEVC_PROFILES[profileIdc] ?? `profile ${profileIdc}`;
  let bitDepth: number | null = profileIdc === 2 ? 10 : profileIdc === 1 ? 8 : null;
  let chroma: string | null = profileIdc === 1 || profileIdc === 2 ? "4:2:0" : null;
  if (payload.length >= 15) {
    const br = new BitReader(payload.subarray(13));
    if (br.bits(4) != null && br.bits(12) != null && br.bits(6) != null && br.bits(2) != null && br.bits(6) != null) {
      const chromaIdc = br.bits(2);
      if (chromaIdc != null && br.bits(5) != null) {
        const lumaMinus8 = br.bits(3);
        if (lumaMinus8 != null) {
          bitDepth = lumaMinus8 + 8;
          chroma = chromaIdc === 0 ? "4:0:0" : chromaIdc === 1 ? "4:2:0" : chromaIdc === 2 ? "4:2:2" : "4:4:4";
        }
      }
    }
  }
  const codecString = `${fourcc}.${profileIdc}.6.L${levelIdc}.B0`;
  return desc({
    codecName: `HEVC ${profile}@L${hevcLevelLabel(levelIdc)}`,
    profile: `${profile}@L${hevcLevelLabel(levelIdc)}`,
    badge: "hevc",
    bitDepth,
    chroma,
    codecString,
    scanType: "unknown",
  });
}

export function describeAv1(payload: Uint8Array): CodecDesc {
  const base = codecFromFourcc("av01");
  if (payload.length < 4) return base;
  const br = new BitReader(payload);
  const marker = br.bit1();
  const version = br.bits(7);
  if (marker == null || version == null) return base;
  const profile = br.bits(3);
  const level = br.bits(5);
  const tier = br.bit1();
  const high = br.bit1();
  const twelve = br.bit1();
  const mono = br.bit1();
  const subX = br.bit1();
  const subY = br.bit1();
  if ([profile, level, tier, high, twelve, mono, subX, subY].some((v) => v == null)) return base;
  const bitDepth = high ? (twelve ? 12 : 10) : 8;
  let chroma = "4:2:0";
  if (mono) chroma = "4:0:0";
  else if (subX === 1 && subY === 1) chroma = "4:2:0";
  else if (subX === 1 && subY === 0) chroma = "4:2:2";
  else chroma = "4:4:4";
  const profileName = profile === 0 ? "Main" : profile === 1 ? "High" : profile === 2 ? "Professional" : `profile ${profile}`;
  const levelStr = String(level).padStart(2, "0");
  const codecString = `av01.${profile}.${levelStr}${tier ? "H" : "M"}.${String(bitDepth).padStart(2, "0")}`;
  return desc({
    codecName: `AV1 ${profileName}`,
    profile: profileName,
    badge: "av1",
    bitDepth,
    chroma,
    codecString,
    scanType: "unknown",
  });
}

export function describeAac(aot: number | null): { codecName: string; profile: string | null; codecString: string | null } {
  if (aot === 2) return { codecName: "AAC-LC", profile: "LC", codecString: "mp4a.40.2" };
  if (aot === 5) return { codecName: "HE-AAC", profile: "HE", codecString: "mp4a.40.5" };
  if (aot === 29) return { codecName: "HE-AAC v2", profile: "HEv2", codecString: "mp4a.40.29" };
  if (aot === 23) return { codecName: "AAC-LD", profile: "LD", codecString: "mp4a.40.23" };
  return { codecName: "AAC", profile: null, codecString: "mp4a.40.2" };
}

export function parseAudioSpecificConfig(asc: Uint8Array): { aot: number; sampleRate: number | null; channels: number | null } | null {
  if (asc.length < 2) return null;
  const br = new BitReader(asc);
  let aot = br.bits(5);
  if (aot == null) return null;
  if (aot === 31) {
    const ext = br.bits(6);
    if (ext == null) return null;
    aot = 32 + ext;
  }
  let freqIndex = br.bits(4);
  if (freqIndex == null) return null;
  const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  let sampleRate: number | null = null;
  if (freqIndex === 15) {
    sampleRate = br.bits(24);
  } else if (freqIndex < rates.length) sampleRate = rates[freqIndex];
  const channels = br.bits(4);
  return { aot, sampleRate, channels: channels ?? null };
}

export function describeMatroskaCodec(codecId: string): CodecDesc {
  const map: Record<string, CodecDesc> = {
    "V_MPEG4/ISO/AVC": desc({ codecName: "H.264", badge: "h264", codecString: "avc1" }),
    "V_MPEGH/ISO/HEVC": desc({ codecName: "HEVC", badge: "hevc", codecString: "hvc1" }),
    V_AV1: desc({ codecName: "AV1", badge: "av1", codecString: "av01" }),
    "V_VP8": desc({ codecName: "VP8", badge: "neutral", codecString: "vp8" }),
    "V_VP9": desc({ codecName: "VP9", badge: "neutral", codecString: "vp9" }),
    "V_PRORES": desc({ codecName: "Apple ProRes", badge: "prores" }),
    "V_MJPEG": desc({ codecName: "Motion JPEG", badge: "neutral" }),
    "V_UNCOMPRESSED": desc({ codecName: "Uncompressed", badge: "neutral" }),
    "A_AAC": { ...NEUTRAL, codecName: "AAC", codecString: "mp4a.40.2", badge: "neutral" },
    "A_OPUS": desc({ codecName: "Opus", badge: "neutral", codecString: "opus" }),
    "A_VORBIS": desc({ codecName: "Vorbis", badge: "neutral" }),
    "A_FLAC": desc({ codecName: "FLAC", badge: "neutral" }),
    "A_AC3": desc({ codecName: "AC-3", badge: "neutral", codecString: "ac-3" }),
    "A_EAC3": desc({ codecName: "E-AC-3", badge: "neutral" }),
    "A_PCM/INT/LIT": desc({ codecName: "PCM", badge: "neutral" }),
    "A_PCM/INT/BIG": desc({ codecName: "PCM", badge: "neutral" }),
    "A_PCM/FLOAT/IEEE": desc({ codecName: "PCM float", badge: "neutral" }),
    "A_MPEG/L3": desc({ codecName: "MP3", badge: "neutral" }),
  };
  if (map[codecId]) return { ...map[codecId] };
  if (codecId.startsWith("A_PCM")) return desc({ codecName: "PCM", badge: "neutral", codecString: codecId });
  return desc({ codecName: codecId || "Unknown", badge: "neutral", codecString: codecId || null });
}

export function audioFromFourcc(fourcc: string): { codecName: string; codecString: string | null; bitDepth: number | null } {
  const pcm: Record<string, [string, number | null]> = {
    sowt: ["PCM", 16],
    twos: ["PCM", 16],
    lpcm: ["PCM", null],
    in24: ["PCM", 24],
    in32: ["PCM", 32],
    fl32: ["PCM float", 32],
    fl64: ["PCM float", 64],
    raw: ["PCM", 8],
    NONE: ["PCM", null],
  };
  if (pcm[fourcc]) return { codecName: pcm[fourcc][0], codecString: fourcc, bitDepth: pcm[fourcc][1] };
  if (fourcc === "mp4a") return { codecName: "AAC", codecString: "mp4a.40.2", bitDepth: null };
  if (fourcc === "ac-3" || fourcc === "sac3") return { codecName: "AC-3", codecString: "ac-3", bitDepth: null };
  if (fourcc === "ec-3") return { codecName: "E-AC-3", codecString: "ec-3", bitDepth: null };
  if (fourcc === "Opus" || fourcc === "opus") return { codecName: "Opus", codecString: "opus", bitDepth: null };
  if (fourcc === ".mp3" || fourcc === "mp3 ") return { codecName: "MP3", codecString: "mp3", bitDepth: null };
  if (fourcc === "alac") return { codecName: "ALAC", codecString: "alac", bitDepth: null };
  if (fourcc === "ulaw") return { codecName: "μ-law", codecString: "ulaw", bitDepth: 8 };
  if (fourcc === "alaw") return { codecName: "A-law", codecString: "alaw", bitDepth: 8 };
  return { codecName: fourcc.trim() || "Audio", codecString: fourcc, bitDepth: null };
}
