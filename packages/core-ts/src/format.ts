export function formatBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  const digits = v >= 100 ? 0 : v >= 10 ? 1 : 2;
  return `${v.toFixed(digits)} ${units[u]}`;
}

export function formatBitrate(bps: number | null | undefined): string {
  if (bps == null || !Number.isFinite(bps) || bps <= 0) return "—";
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mb/s`;
  if (bps >= 1000) return `${Math.round(bps / 1000)} kb/s`;
  return `${Math.round(bps)} b/s`;
}

export function formatTimecode(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return "—";
  const sign = sec < 0 ? "−" : "";
  const a = Math.abs(sec);
  const h = Math.floor(a / 3600);
  const m = Math.floor((a % 3600) / 60);
  const s = a % 60;
  const whole = Math.floor(s);
  const ms = Math.round((s - whole) * 1000);
  const ss = `${String(whole).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
  if (h > 0) return `${sign}${h}:${String(m).padStart(2, "0")}:${ss}`;
  return `${sign}${String(m).padStart(2, "0")}:${ss}`;
}

export function formatFps(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return "—";
  const rounded = Math.round(n * 1000) / 1000;
  return `${rounded} fps`;
}

export function formatHex(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0x0";
  return `0x${Math.floor(n).toString(16)}`;
}
