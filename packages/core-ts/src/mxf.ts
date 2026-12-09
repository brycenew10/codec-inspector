import { readExact } from "./bytes";
import type { ByteSource, Progress } from "./types";

const HEADER_PREFIX = [0x06, 0x0e, 0x2b, 0x34, 0x02, 0x05, 0x01, 0x01, 0x0d, 0x01, 0x02, 0x01, 0x01, 0x02];

export interface MxfParse {
  notes: string[];
  durationSec: null;
}

function hex(d: Uint8Array): string {
  return Array.from(d).map((b) => b.toString(16).padStart(2, "0")).join(" ");
}

function ber(data: Uint8Array, offset: number): { length: number; next: number } | null {
  if (offset >= data.length) return null;
  const b = data[offset];
  if ((b & 0x80) === 0) return { length: b, next: offset + 1 };
  const n = b & 0x7f;
  if (n === 0 || n > 8 || offset + 1 + n > data.length) return null;
  let length = 0;
  for (let i = 0; i < n; i++) length = length * 256 + data[offset + 1 + i];
  return { length, next: offset + 1 + n };
}

export async function parseMxf(
  source: ByteSource,
  _fileName: string,
  opts?: { onProgress?: (p: Progress) => void },
): Promise<MxfParse> {
  const notes: string[] = [
    "MXF is recognized from the partition-pack key. This probe reads the header partition only and does not walk body partitions or the full index.",
  ];
  const cap = Math.min(source.size, 1024 * 1024);
  const head = await readExact(source, 0, Math.min(cap, 4096));
  opts?.onProgress?.({
    phase: "MXF header partition",
    accountedBytes: head.length,
    totalBytes: source.size,
    boxesSeen: 1,
    current: { kind: "MXF", label: "Header partition", offset: 0, size: head.length, header: Array.from(head.subarray(0, 16)) },
  });
  let isHeader = true;
  for (let i = 0; i < HEADER_PREFIX.length; i++) {
    if (head[i] !== HEADER_PREFIX[i]) isHeader = false;
  }
  if (!isHeader) {
    notes.push("The file starts with the MXF key prefix, but the first pack is not a header partition.");
    return { notes, durationSec: null };
  }
  const length = ber(head, 16);
  if (!length) {
    notes.push("The header partition length could not be read.");
    return { notes, durationSec: null };
  }
  const value = length.next;
  if (value + 96 <= head.length) {
    const op = head.subarray(value + 64, value + 80);
    notes.push(`Operational pattern UL: ${hex(op)}.`);
    const count = new DataView(head.buffer, head.byteOffset + value + 80, 4).getUint32(0);
    const each = new DataView(head.buffer, head.byteOffset + value + 84, 4).getUint32(0);
    if (each === 16 && count > 0 && count < 32) {
      const labels: string[] = [];
      for (let i = 0; i < count; i++) {
        const o = value + 88 + i * 16;
        if (o + 16 > head.length) break;
        labels.push(hex(head.subarray(o, o + 16)));
      }
      if (labels.length) notes.push(`Essence container UL${labels.length > 1 ? "s" : ""}: ${labels.join("; ")}.`);
    }
  } else {
    notes.push("Header partition value extends past the probe window; essence labels were not read.");
  }
  return { notes, durationSec: null };
}
