export interface ScanRegion {
  startSec: number;
  endSec: number;
  reason: "suspect" | "sparse" | "full";
}

export interface RegionPlan {
  regions: ScanRegion[];
  capped: boolean;
  exhaustive: false;
}

/**
 * Suspect mode windows each issue, plus a sparse sample across the file.
 * Full mode walks fixed chunks. Neither mode is an exhaustive certification.
 */
export function planDeepRegions(args: {
  durationSec: number;
  issueTimes: number[];
  mode: "suspect" | "full";
  marginSec?: number;
  sparseIntervalSec?: number;
  sparseLengthSec?: number;
  fullChunkSec?: number;
  maxRegions?: number;
}): RegionPlan {
  const duration = Math.max(0, args.durationSec);
  const margin = args.marginSec ?? 1;
  const sparseEvery = args.sparseIntervalSec ?? 20;
  const sparseLen = args.sparseLengthSec ?? 0.5;
  const chunk = args.fullChunkSec ?? 10;
  const maxRegions = args.maxRegions ?? 48;
  const regions: ScanRegion[] = [];

  if (args.mode === "full") {
    if (duration <= 0) return { regions: [], capped: false, exhaustive: false };
    const total = Math.ceil(duration / chunk);
    const keep = Math.min(total, Math.max(maxRegions, 200));
    for (let i = 0; i < keep; i++) {
      const start = i * chunk;
      regions.push({ startSec: start, endSec: Math.min(duration, start + chunk), reason: "full" });
    }
    return { regions, capped: keep < total, exhaustive: false };
  }

  for (const t of args.issueTimes) {
    if (!Number.isFinite(t)) continue;
    const start = Math.max(0, t - margin);
    const end = duration > 0 ? Math.min(duration, t + margin) : t + margin;
    if (end > start) regions.push({ startSec: start, endSec: end, reason: "suspect" });
  }
  if (duration > 0) {
    for (let t = 0; t < duration; t += sparseEvery) {
      const end = Math.min(duration, t + sparseLen);
      if (end > t) regions.push({ startSec: t, endSec: end, reason: "sparse" });
    }
  }
  regions.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  const merged: ScanRegion[] = [];
  for (const region of regions) {
    const last = merged[merged.length - 1];
    if (last && region.startSec <= last.endSec + 0.05) {
      last.endSec = Math.max(last.endSec, region.endSec);
      if (region.reason === "suspect" || last.reason === "suspect") last.reason = "suspect";
      else if (region.reason === "full" || last.reason === "full") last.reason = "full";
    } else merged.push({ ...region });
  }
  if (merged.length <= maxRegions) return { regions: merged, capped: false, exhaustive: false };
  const suspect = merged.filter((r) => r.reason === "suspect");
  const rest = merged.filter((r) => r.reason !== "suspect");
  const kept = [...suspect, ...rest].slice(0, maxRegions).sort((a, b) => a.startSec - b.startSec);
  return { regions: kept, capped: true, exhaustive: false };
}
