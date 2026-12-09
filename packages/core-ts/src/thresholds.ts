export const THRESHOLDS = {
  gapFactor: 1.75,
  jitterRatio: 0.15,
  shortFactor: 0.25,
  longGopFrames: 250,
  longGopSeconds: 10,
  maxIssues: 400,
  maxSamplesWalked: 5_000_000,
  freezeMad: 2,
  freezeMinFrames: 8,
  deepMarginSec: 1,
  deepSparseIntervalSec: 20,
  deepSparseLengthSec: 0.5,
  deepFullChunkSec: 10,
  deepMaxRegions: 48,
} as const;

export const THRESHOLDS_SUMMARY =
  "Nominal frame duration is the most common duration in the sample table. " +
  "A gap is a frame at least 1.75× that long. Jitter is a departure of more than 15% that is still shorter than a gap. " +
  "Normal B-frame reordering is not treated as out of order; only a composition offset larger than 10 seconds is. " +
  "Long GOP means more than 250 frames or 10 seconds between keyframes. " +
  "Pass 2 is a sampled decode, not a certificate that every frame is clean.";

export function thresholdInfo() {
  return {
    gapFactor: THRESHOLDS.gapFactor,
    jitterRatio: THRESHOLDS.jitterRatio,
    shortFactor: THRESHOLDS.shortFactor,
    longGopFrames: THRESHOLDS.longGopFrames,
    longGopSeconds: THRESHOLDS.longGopSeconds,
    deepScanExhaustive: false as const,
    summary: THRESHOLDS_SUMMARY,
  };
}
