import { describe, expect, it } from "vitest";
import { codecFromFourcc, describeAv1, describeAvc, describeHevc } from "./codecs";
import { planDeepRegions } from "./regions";
import { computePcmPeaks } from "./pcm";
import { memorySource } from "./bytes";

describe("codec names", () => {
  it("names H.264 High@L4.1 from avcC", () => {
    const avcC = Uint8Array.of(1, 0x64, 0x00, 0x29, 0xff, 0xe0);
    const codec = describeAvc(avcC, "avc1");
    expect(codec.codecName).toBe("H.264 High@L4.1");
    expect(codec.codecString).toBe("avc1.640029");
    expect(codec.badge).toBe("h264");
    expect(codec.profile).toBe("High@L4.1");
  });

  it("names HEVC Main 10 from hvcC", () => {
    const hvcC = new Uint8Array(13);
    hvcC[0] = 1;
    hvcC[1] = 2;
    hvcC[12] = 123;
    const codec = describeHevc(hvcC, "hvc1");
    expect(codec.codecName).toBe("HEVC Main 10@L4.1");
    expect(codec.badge).toBe("hevc");
    expect(codec.bitDepth).toBe(10);
  });

  it("names AV1 Main 10-bit 4:2:0", () => {
    const av1C = Uint8Array.of(0x81, 0x08, 0x4c, 0x00);
    const codec = describeAv1(av1C);
    expect(codec.codecName).toBe("AV1 Main");
    expect(codec.badge).toBe("av1");
    expect(codec.bitDepth).toBe(10);
    expect(codec.chroma).toBe("4:2:0");
    expect(codec.codecString).toBe("av01.0.08M.10");
  });

  it("maps show-content fourccs", () => {
    expect(codecFromFourcc("apch")).toMatchObject({ codecName: "Apple ProRes 422 HQ", badge: "prores", bitDepth: 10, chroma: "4:2:2" });
    expect(codecFromFourcc("ap4x")).toMatchObject({ codecName: "Apple ProRes 4444 XQ", badge: "prores", chroma: "4:4:4" });
    expect(codecFromFourcc("Hap1").badge).toBe("hap");
    expect(codecFromFourcc("Hap5").codecName).toBe("HAP Q");
    expect(codecFromFourcc("HapY").codecName).toBe("HAP Alpha");
    expect(codecFromFourcc("HapM").codecName).toBe("HAP Q Alpha");
    expect(codecFromFourcc("nclc")).toMatchObject({ codecName: "NotchLC", badge: "notchlc" });
    expect(codecFromFourcc("DXDI")).toMatchObject({ codecName: "Resolume DXV", badge: "neutral" });
    expect(codecFromFourcc("vp09").badge).toBe("neutral");
  });
});

describe("deep scan regions", () => {
  it("merges nearby suspect windows and adds a sparse sample", () => {
    const plan = planDeepRegions({
      durationSec: 30,
      issueTimes: [5, 5.2],
      mode: "suspect",
      marginSec: 1,
      sparseIntervalSec: 20,
      sparseLengthSec: 0.5,
    });
    expect(plan.exhaustive).toBe(false);
    expect(plan.capped).toBe(false);
    expect(plan.regions.map((r) => [r.reason, Number(r.startSec.toFixed(2)), Number(r.endSec.toFixed(2))])).toEqual([
      ["sparse", 0, 0.5],
      ["suspect", 4, 6.2],
      ["sparse", 20, 20.5],
    ]);
  });
});

describe("pcm peaks", () => {
  it("reads real sample peaks and does not invent silence in a loud bucket", async () => {
    const frames = new Int16Array([0, 0, 32767, -32768, 0, 0, 0, 0]);
    const bytes = new Uint8Array(frames.buffer.slice(0));
    const peaks = await computePcmPeaks(memorySource(bytes), {
      offset: 0,
      byteLength: bytes.length,
      channels: 1,
      sampleRate: 8,
      bitsPerSample: 16,
      format: "s16le",
    }, 2);
    expect(peaks.source).toBe("pcm");
    expect(peaks.max[0]).toBeGreaterThan(0.9);
    expect(peaks.max[1]).toBe(0);
  });
});
