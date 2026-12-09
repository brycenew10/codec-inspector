import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { analyzeTiming } from "./timing";
import type { TimingInput } from "./types";

interface Expectation {
  kind: string;
  severity: string;
  frameNumber: number;
}

interface Case {
  name: string;
  input: TimingInput & { sync: number[] | "all" | "none" };
  expect: Expectation[];
}

const fixture = JSON.parse(
  readFileSync(new URL("../../../fixtures/timing-cases.json", import.meta.url), "utf8"),
) as { cases: Case[] };

describe("timing table analyzer", () => {
  for (const item of fixture.cases) {
    it(item.name, () => {
      const sync = item.input.sync;
      const input: TimingInput = {
        ...item.input,
        syncSamples: sync === "all" ? null : sync === "none" ? [] : sync,
      };
      const result = analyzeTiming(input);
      expect(result.issues.map((issue) => ({
        kind: issue.kind,
        severity: issue.severity,
        frameNumber: issue.frameNumber,
      }))).toEqual(item.expect);
    });
  }

  it("describes a gap in plain language", () => {
    const gap = fixture.cases.find((item) => item.name === "gap");
    if (!gap) throw new Error("missing gap case");
    const result = analyzeTiming({ ...gap.input, syncSamples: null });
    expect(result.issues[0]?.description).toMatch(/frame 31/i);
    expect(result.issues[0]?.description).toMatch(/nominal/i);
    expect(result.issues[0]?.timestampSec).toBeCloseTo(1, 5);
    expect(result.vfr).toBe(true);
  });

  it("treats a clean constant table as CFR", () => {
    const clean = fixture.cases.find((item) => item.name === "clean cfr");
    if (!clean) throw new Error("missing clean case");
    const result = analyzeTiming({
      ...clean.input,
      syncSamples: clean.input.sync as number[],
    });
    expect(result.vfr).toBe(false);
    expect(result.nominalDelta).toBe(1000);
    expect(result.maxGopFrames).toBe(30);
  });
});
