import { describe, expect, it } from "vitest";
import { memorySource } from "./bytes";
import { inspectMedia } from "./inspect";

function u32(n: number): Uint8Array {
  return Uint8Array.of((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function ascii(s: string): Uint8Array {
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

function box(type: string, payload: Uint8Array): Uint8Array {
  return concat(u32(8 + payload.length), ascii(type), payload);
}

function fullbox(type: string, payload: Uint8Array): Uint8Array {
  return box(type, concat(Uint8Array.of(0, 0, 0, 0), payload));
}

function videoEntry(fourcc: string, width: number, height: number, child: Uint8Array | null): Uint8Array {
  const extra = child?.length ?? 0;
  const entry = new Uint8Array(86 + extra);
  const view = new DataView(entry.buffer);
  view.setUint32(0, entry.length);
  entry.set(ascii(fourcc), 4);
  view.setUint16(14, 1);
  view.setUint16(32, width);
  view.setUint16(34, height);
  view.setUint32(36, 0x00480000);
  view.setUint32(40, 0x00480000);
  view.setUint16(48, 1);
  view.setUint16(82, 24);
  view.setInt16(84, -1);
  if (child) entry.set(child, 86);
  return entry;
}

function audioEntry(): Uint8Array {
  const esdsBody = concat(
    Uint8Array.of(0, 0, 0, 0),
    Uint8Array.of(0x03, 0x80 | 25),
    Uint8Array.of(0, 0, 0),
    Uint8Array.of(0x04, 0x80 | 17),
    Uint8Array.of(0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
    Uint8Array.of(0x05, 0x80 | 2, 0x11, 0x90),
    Uint8Array.of(0x06, 0x80 | 1, 0x02),
  );
  // The length bytes above are approximate; the parser walks tags. Rebuild with exact lengths.
  const dsi = Uint8Array.of(0x05, 2, 0x11, 0x90);
  const decInner = concat(Uint8Array.of(0x40, 0x15, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0), dsi);
  const dec = concat(Uint8Array.of(0x04, decInner.length), decInner);
  const esInner = concat(Uint8Array.of(0, 1, 0), dec, Uint8Array.of(0x06, 1, 0x02));
  const es = concat(Uint8Array.of(0x03, esInner.length), esInner);
  const esds = box("esds", concat(Uint8Array.of(0, 0, 0, 0), es));
  const entry = new Uint8Array(36 + esds.length);
  const view = new DataView(entry.buffer);
  view.setUint32(0, entry.length);
  entry.set(ascii("mp4a"), 4);
  view.setUint16(14, 1);
  view.setUint16(24, 2);
  view.setUint16(26, 16);
  view.setUint32(32, 48000 << 16);
  entry.set(esds, 36);
  return entry;
}

function mvhd(timescale: number, duration: number): Uint8Array {
  const payload = new Uint8Array(16);
  const view = new DataView(payload.buffer);
  view.setUint32(8, timescale);
  view.setUint32(12, duration);
  return fullbox("mvhd", payload);
}

function tkhd(trackId: number, duration: number, width: number, height: number): Uint8Array {
  const payload = new Uint8Array(80);
  const view = new DataView(payload.buffer);
  view.setUint32(8, trackId);
  view.setUint32(16, duration);
  view.setUint32(72, width << 16);
  view.setUint32(76, height << 16);
  return fullbox("tkhd", payload);
}

function mdhd(timescale: number, duration: number): Uint8Array {
  const payload = new Uint8Array(20);
  const view = new DataView(payload.buffer);
  view.setUint32(8, timescale);
  view.setUint32(12, duration);
  view.setUint16(16, 0x55c4);
  return fullbox("mdhd", payload);
}

function hdlr(kind: string): Uint8Array {
  return fullbox("hdlr", concat(u32(0), ascii(kind), new Uint8Array(12), ascii("Handler\0")));
}

function stts(entries: [number, number][]): Uint8Array {
  const payload = new Uint8Array(4 + entries.length * 8);
  const view = new DataView(payload.buffer);
  view.setUint32(0, entries.length);
  entries.forEach(([count, delta], i) => {
    view.setUint32(4 + i * 8, count);
    view.setUint32(8 + i * 8, delta);
  });
  return fullbox("stts", payload);
}

function stsc(samples: number): Uint8Array {
  const payload = new Uint8Array(16);
  const view = new DataView(payload.buffer);
  view.setUint32(0, 1);
  view.setUint32(4, 1);
  view.setUint32(8, samples);
  view.setUint32(12, 1);
  return fullbox("stsc", payload);
}

function stsz(size: number, count: number): Uint8Array {
  const payload = new Uint8Array(8);
  const view = new DataView(payload.buffer);
  view.setUint32(0, size);
  view.setUint32(4, count);
  return fullbox("stsz", payload);
}

function stco(offset: number): Uint8Array {
  const payload = new Uint8Array(8);
  const view = new DataView(payload.buffer);
  view.setUint32(0, 1);
  view.setUint32(4, offset);
  return fullbox("stco", payload);
}

function stss(samples: number[]): Uint8Array {
  const payload = new Uint8Array(4 + samples.length * 4);
  const view = new DataView(payload.buffer);
  view.setUint32(0, samples.length);
  samples.forEach((n, i) => view.setUint32(4 + i * 4, n));
  return fullbox("stss", payload);
}

function buildIso(opts: {
  major: string;
  fourcc: string;
  width: number;
  height: number;
  child: Uint8Array | null;
  samples: number;
  timescale: number;
  deltas: [number, number][];
  withAudio?: boolean;
  mdatFirst?: boolean;
  largeMdat?: boolean;
}) {
  const ftyp = box("ftyp", concat(ascii(opts.major), u32(0), ascii(opts.major), ascii("isom")));
  const sampleCount = opts.deltas.reduce((s, [count]) => s + count, 0);
  const videoTrack = box("trak", concat(
    tkhd(1, opts.timescale, opts.width, opts.height),
    box("mdia", concat(
      mdhd(opts.timescale, opts.timescale),
      hdlr("vide"),
      box("minf", box("stbl", concat(
        fullbox("stsd", concat(u32(1), videoEntry(opts.fourcc, opts.width, opts.height, opts.child))),
        stts(opts.deltas),
        stsc(sampleCount),
        stsz(8, sampleCount),
        stco(0),
        stss([1]),
      ))),
    )),
  ));
  const audioTrack = opts.withAudio
    ? box("trak", concat(
        tkhd(2, opts.timescale, 0, 0),
        box("mdia", concat(
          mdhd(opts.timescale, opts.timescale),
          hdlr("soun"),
          box("minf", box("stbl", concat(
            fullbox("stsd", concat(u32(1), audioEntry())),
            stts([[sampleCount, Math.round(opts.timescale / sampleCount) || 1]]),
            stsc(sampleCount),
            stsz(4, sampleCount),
            stco(0),
          ))),
        )),
      ))
    : new Uint8Array();
  const moovBody = concat(mvhd(opts.timescale, opts.timescale), videoTrack, audioTrack);
  const moov = box("moov", moovBody);
  const mdatPayload = new Uint8Array(4096);
  let mdat: Uint8Array;
  if (opts.largeMdat) {
    const header = new Uint8Array(16);
    const view = new DataView(header.buffer);
    view.setUint32(0, 1);
    header.set(ascii("mdat"), 4);
    view.setUint32(8, 0);
    view.setUint32(12, 16 + mdatPayload.length);
    mdat = concat(header, mdatPayload);
  } else {
    mdat = box("mdat", mdatPayload);
  }
  const file = opts.mdatFirst ? concat(ftyp, mdat, moov) : concat(ftyp, moov, mdat);
  const mdatAt = opts.mdatFirst ? ftyp.length : ftyp.length + moov.length;
  const headerSize = opts.largeMdat ? 16 : 8;
  const dataOffset = mdatAt + headerSize;
  const patched = file.slice();
  // Patch every stco. There is one per track; both can point at the same payload for this fixture.
  let search = 0;
  const needle = ascii("stco");
  while (search < patched.length - 16) {
    if (patched[search] === needle[0] && patched[search + 1] === needle[1] && patched[search + 2] === needle[2] && patched[search + 3] === needle[3]) {
      const view = new DataView(patched.buffer, patched.byteOffset + search + 4);
      // fullbox version (4) + entry count (4) then offset
      view.setUint32(8, dataOffset);
    }
    search++;
  }
  return patched;
}

function vint(n: number): Uint8Array {
  if (n < 0x7f) return Uint8Array.of(0x80 | n);
  const v = 0x4000 | n;
  return Uint8Array.of((v >> 8) & 255, v & 255);
}

function el(id: number[], payload: Uint8Array): Uint8Array {
  return concat(Uint8Array.from(id), vint(payload.length), payload);
}

function u8n(n: number, bytes: number): Uint8Array {
  const out = new Uint8Array(bytes);
  for (let i = bytes - 1; i >= 0; i--) {
    out[i] = n & 255;
    n = Math.floor(n / 256);
  }
  return out;
}

function webmFile(unknownCluster = false): Uint8Array {
  const ebml = el([0x1a, 0x45, 0xdf, 0xa3], concat(
    el([0x42, 0x82], ascii("webm")),
  ));
  const info = el([0x15, 0x49, 0xa9, 0x66], concat(
    el([0x2a, 0xd7, 0xb1], u8n(1_000_000, 3)),
    el([0x44, 0x89], float64(300)),
  ));
  const video = el([0xe0], concat(el([0xb0], u8n(320, 2)), el([0xba], u8n(180, 2))));
  const vtrack = el([0xae], concat(
    el([0xd7], Uint8Array.of(1)),
    el([0x83], Uint8Array.of(1)),
    el([0x86], ascii("V_VP9")),
    video,
  ));
  const audio = el([0xe1], concat(
    el([0xb5], float64(48000)),
    el([0x9f], Uint8Array.of(2)),
  ));
  const atrack = el([0xae], concat(
    el([0xd7], Uint8Array.of(2)),
    el([0x83], Uint8Array.of(2)),
    el([0x86], ascii("A_OPUS")),
    audio,
  ));
  const tracks = el([0x16, 0x54, 0xae, 0x6b], concat(vtrack, atrack));
  const times = [0, 33, 66, 99, 132, 300];
  const blocks = times.map((t, i) => {
    const payload = new Uint8Array(8);
    payload[0] = 0x81;
    payload[1] = (t >> 8) & 255;
    payload[2] = t & 255;
    payload[3] = i === 0 || true ? 0x80 : 0;
    payload[4] = i;
    return el([0xa3], payload);
  });
  const clusterPayload = concat(el([0xe7], u8n(0, 1)), ...blocks);
  const cluster = unknownCluster
    ? concat(Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0xff), clusterPayload)
    : el([0x1f, 0x43, 0xb6, 0x75], clusterPayload);
  const segment = el([0x18, 0x53, 0x80, 0x67], concat(info, tracks, cluster));
  return concat(ebml, segment);
}

function float64(n: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, n);
  return out;
}

function wavFile(): Uint8Array {
  const fmt = new Uint8Array(16);
  const view = new DataView(fmt.buffer);
  view.setUint16(0, 1, true);
  view.setUint16(2, 2, true);
  view.setUint32(4, 48000, true);
  view.setUint32(8, 192000, true);
  view.setUint16(12, 4, true);
  view.setUint16(14, 16, true);
  const data = new Uint8Array(19200);
  const fmtChunk = chunk("fmt ", fmt);
  const dataChunk = chunk("data", data);
  const body = concat(ascii("WAVE"), fmtChunk, dataChunk);
  return chunk("RIFF", body);
}

function chunk(id: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  out.set(ascii(id), 0);
  new DataView(out.buffer).setUint32(4, payload.length, true);
  out.set(payload, 8);
  return out;
}

describe("container parsers", () => {
  it("reads an H.264 High MP4 with AAC and a moov-at-end largesize mdat", async () => {
    const avcC = box("avcC", Uint8Array.of(1, 0x64, 0x00, 0x29, 0xff, 0xe1, 0x00, 0x02, 0x67, 0x64, 0x00));
    const file = buildIso({
      major: "isom",
      fourcc: "avc1",
      width: 320,
      height: 180,
      child: avcC,
      samples: 30,
      timescale: 30000,
      deltas: [[30, 1000]],
      withAudio: true,
      mdatFirst: true,
      largeMdat: true,
    });
    const { report } = await inspectMedia(memorySource(file), "spot.mp4");
    expect(report.container).toBe("mp4");
    expect(report.video[0]).toMatchObject({
      codecName: "H.264 High@L4.1",
      codecString: "avc1.640029",
      badge: "h264",
      width: 320,
      height: 180,
    });
    expect(report.video[0].frameRate).toBeCloseTo(30, 2);
    expect(report.audio[0].codecName).toMatch(/AAC/);
    expect(report.audio[0].channels).toBe(2);
    expect(report.audio[0].sampleRate).toBe(48000);
    expect(report.boxes.some((b) => b.kind === "mdat" && b.headerSize === 16)).toBe(true);
    expect(report.issues.filter((i) => i.severity === "error")).toEqual([]);
  });

  it("names ProRes, HAP and NotchLC from the sample description", async () => {
    for (const [fourcc, name, badge] of [
      ["apch", "Apple ProRes 422 HQ", "prores"],
      ["Hap5", "HAP Q", "hap"],
      ["nclc", "NotchLC", "notchlc"],
    ] as const) {
      const file = buildIso({
        major: "qt  ",
        fourcc,
        width: 1920,
        height: 1080,
        child: null,
        samples: 24,
        timescale: 24,
        deltas: [[24, 1]],
      });
      const { report } = await inspectMedia(memorySource(file), `${fourcc}.mov`);
      expect(report.container).toBe("mov");
      expect(report.video[0].codecName).toBe(name);
      expect(report.video[0].badge).toBe(badge);
      expect(report.video[0].width).toBe(1920);
    }
  });

  it("flags a timestamp gap stored in stts", async () => {
    const avcC = box("avcC", Uint8Array.of(1, 0x64, 0x00, 0x29, 0xff, 0xe0));
    const file = buildIso({
      major: "isom",
      fourcc: "avc1",
      width: 320,
      height: 180,
      child: avcC,
      samples: 80,
      timescale: 30,
      deltas: [[30, 1], [1, 11], [49, 1]],
    });
    const { report } = await inspectMedia(memorySource(file), "gap.mp4");
    const gap = report.issues.find((issue) => issue.kind === "timestamp-gap");
    expect(gap?.frameNumber).toBe(31);
    expect(gap?.byteOffset).not.toBeNull();
  });

  it("reads a WebM with VP9, Opus and a timestamp gap, including an unknown-size cluster", async () => {
    for (const unknown of [false, true]) {
      const { report } = await inspectMedia(memorySource(webmFile(unknown)), "clip.webm");
      expect(report.container).toBe("webm");
      expect(report.video[0]).toMatchObject({ codecName: "VP9", width: 320, height: 180, badge: "neutral" });
      expect(report.audio[0]).toMatchObject({ codecName: "Opus", channels: 2, sampleRate: 48000 });
      expect(report.issues.some((issue) => issue.kind === "timestamp-gap" && issue.frameNumber === 5)).toBe(true);
      expect(report.boxes.some((b) => b.kind === "Clusters")).toBe(true);
    }
  });

  it("reads a PCM WAV", async () => {
    const { report, pcm } = await inspectMedia(memorySource(wavFile()), "tone.wav");
    expect(report.container).toBe("wav");
    expect(report.audio[0]).toMatchObject({ channels: 2, sampleRate: 48000, bitDepth: 16 });
    expect(report.audio[0].codecName).toMatch(/PCM 16-bit/);
    expect(report.durationSec).toBeCloseTo(0.1, 3);
    expect(pcm?.format).toBe("s16le");
    expect(report.boxes[0].children.some((b) => b.kind === "fmt")).toBe(true);
  });

  it("recognizes MXF and refuses a random file without throwing", async () => {
    const mxf = new Uint8Array(128);
    const key = [0x06, 0x0e, 0x2b, 0x34, 0x02, 0x05, 0x01, 0x01, 0x0d, 0x01, 0x02, 0x01, 0x01, 0x02, 0x01, 0x00];
    mxf.set(key, 0);
    mxf[16] = 96;
    const { report } = await inspectMedia(memorySource(mxf), "spot.mxf");
    expect(report.container).toBe("mxf");
    expect(report.notes.some((n) => /header partition/i.test(n))).toBe(true);

    const junk = ascii("this is not media!!!!");
    const unknown = await inspectMedia(memorySource(junk), "notes.txt");
    expect(unknown.report.container).toBe("unknown");
    expect(unknown.report.notes[0]).toMatch(/does not look like/i);
  });
});
