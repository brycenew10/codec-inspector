export function u16(d: Uint8Array, o: number): number {
  return ((d[o] << 8) | d[o + 1]) >>> 0;
}

export function u32(d: Uint8Array, o: number): number {
  return ((d[o] * 0x1000000 + ((d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3])) >>> 0);
}

export function i32(d: Uint8Array, o: number): number {
  const n = u32(d, o);
  return n > 0x7fffffff ? n - 0x100000000 : n;
}

export function u64(d: Uint8Array, o: number): number {
  const hi = u32(d, o);
  const lo = u32(d, o + 4);
  const n = hi * 0x100000000 + lo;
  if (!Number.isSafeInteger(n)) {
    throw new Error("Value is larger than JavaScript can address exactly");
  }
  return n;
}

export function u16le(d: Uint8Array, o: number): number {
  return d[o] | (d[o + 1] << 8);
}

export function u32le(d: Uint8Array, o: number): number {
  return (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] * 0x1000000)) >>> 0;
}

export function u64le(d: Uint8Array, o: number): number {
  const lo = u32le(d, o);
  const hi = u32le(d, o + 4);
  const n = hi * 0x100000000 + lo;
  if (!Number.isSafeInteger(n)) {
    throw new Error("Value is larger than JavaScript can address exactly");
  }
  return n;
}

export function fourcc(d: Uint8Array, o: number): string {
  return String.fromCharCode(d[o], d[o + 1], d[o + 2], d[o + 3]);
}

export function hexBytes(d: ArrayLike<number>, max = 32): string {
  const n = Math.min(d.length, max);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) parts.push(d[i].toString(16).padStart(2, "0"));
  return parts.join(" ");
}

export function asciiPreview(d: Uint8Array, o: number, n: number): string {
  let s = "";
  const end = Math.min(d.length, o + n);
  for (let i = o; i < end; i++) {
    const c = d[i];
    s += c >= 32 && c < 127 ? String.fromCharCode(c) : ".";
  }
  return s;
}

export class BitReader {
  private bit = 0;
  constructor(private readonly data: Uint8Array) {}

  get ok(): boolean {
    return this.bit >> 3 < this.data.length;
  }

  bit1(): number | null {
    const i = this.bit >> 3;
    if (i >= this.data.length) return null;
    const shift = 7 - (this.bit & 7);
    this.bit++;
    return (this.data[i] >> shift) & 1;
  }

  bits(n: number): number | null {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const b = this.bit1();
      if (b == null) return null;
      v = (v << 1) | b;
    }
    return v;
  }

  ue(): number | null {
    let zeros = 0;
    while (zeros < 32) {
      const b = this.bit1();
      if (b == null) return null;
      if (b === 1) break;
      zeros++;
    }
    if (zeros >= 32) return null;
    if (zeros === 0) return 0;
    const rest = this.bits(zeros);
    if (rest == null) return null;
    return ((1 << zeros) - 1) + rest;
  }

  se(): number | null {
    const ue = this.ue();
    if (ue == null) return null;
    const sign = ue & 1 ? 1 : -1;
    return sign * Math.ceil(ue / 2);
  }
}

export function stripEmulationPrevention(nal: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < nal.length; i++) {
    if (i + 2 < nal.length && nal[i] === 0 && nal[i + 1] === 0 && nal[i + 2] === 3) {
      out.push(0, 0);
      i += 2;
      continue;
    }
    out.push(nal[i]);
  }
  return Uint8Array.from(out);
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export async function readExact(
  source: { size: number; read(offset: number, length: number): Promise<Uint8Array> },
  offset: number,
  length: number,
): Promise<Uint8Array> {
  if (length <= 0) return new Uint8Array();
  if (offset < 0 || offset > source.size || offset + length > source.size) {
    throw new Error(`Read ${offset}+${length} is outside the file (${source.size} bytes)`);
  }
  const buf = await source.read(offset, length);
  if (buf.length < length) {
    throw new Error(`Short read at ${offset}: wanted ${length}, got ${buf.length}`);
  }
  return buf.length === length ? buf : buf.subarray(0, length);
}

export function memorySource(data: Uint8Array): {
  size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
} {
  return {
    size: data.length,
    async read(offset: number, length: number) {
      return data.subarray(offset, Math.min(data.length, offset + length));
    },
  };
}
