import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { memorySource } from "./bytes";
import { inspectMedia } from "./inspect";

const dir = process.env.FIXTURE_DIR;

describe.skipIf(!dir)("ffmpeg fixtures", () => {
  async function load(name: string) {
    const data = new Uint8Array(readFileSync(`${dir}/${name}`));
    return inspectMedia(memorySource(data), name);
  }

  it("reads H.264/AAC, ProRes, HAP, HEVC, WebM, and WAV", async () => {
    const h264 = (await load("h264.mp4")).report;
    expect(h264.video[0]).toMatchObject({ codecName: "H.264 High@L4.1", codecString: "avc1.640029", width: 640, height: 360, badge: "h264" });
    expect(h264.video[0].frameRate).toBeCloseTo(30, 1);
    expect(h264.audio[0].codecName).toMatch(/AAC/);
    expect(h264.issues.filter((issue) => issue.pass === 1 && issue.kind !== "long-gop")).toEqual([]);

    const prores = (await load("prores.mov")).report;
    expect(prores.container).toBe("mov");
    expect(prores.video[0]).toMatchObject({ codecName: "Apple ProRes 422 HQ", badge: "prores", bitDepth: 10, chroma: "4:2:2", width: 320, height: 180 });

    const hap = (await load("hap.mov")).report;
    expect(hap.video[0]).toMatchObject({ codecId: "Hap1", codecName: "HAP", badge: "hap" });

    const hevc = (await load("hevc.mp4")).report;
    expect(hevc.video[0].codecName).toMatch(/^HEVC Main@L/);
    expect(hevc.video[0].badge).toBe("hevc");

    const webm = (await load("vp9.webm")).report;
    expect(webm.container).toBe("webm");
    expect(webm.video[0]).toMatchObject({ codecName: "VP9", width: 320, height: 180 });
    expect(webm.audio[0].codecName).toBe("Opus");

    const wav = (await load("tone.wav")).report;
    expect(wav.container).toBe("wav");
    expect(wav.audio[0].codecName).toMatch(/PCM 16-bit/);
    expect(wav.audio[0].bitDepth).toBe(16);
  });

  it("finds the injected timestamp gap", async () => {
    const gap = (await load("gap.mp4")).report;
    expect(gap.issues.some((issue) => issue.kind === "timestamp-gap")).toBe(true);
  });
});
