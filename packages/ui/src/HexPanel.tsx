import { useEffect, useMemo, useState } from "react";
import type { BoxNode } from "@codec-inspector/core-ts";
import { formatHex } from "@codec-inspector/core-ts";
import type { OpenedFile } from "./backend";
import { flattenBoxes, type FlatBox } from "./bits";

export interface Highlight {
  start: number;
  end: number;
  label: string;
}

export function HexPanel({
  file,
  boxes,
  load,
  highlight,
  onJump,
}: {
  file: OpenedFile;
  boxes: BoxNode[];
  load: (offset: number, length: number) => Promise<Uint8Array>;
  highlight: Highlight | null;
  onJump: (offset: number) => void;
}) {
  const [openIds, setOpenIds] = useState<Set<string>>(() => new Set(boxes.map((b) => b.id)));
  const flat = useMemo(() => flattenBoxes(boxes, openIds), [boxes, openIds]);
  const [cursor, setCursor] = useState(highlight?.start ?? 0);
  const [bytes, setBytes] = useState<Uint8Array>(new Uint8Array());
  const [base, setBase] = useState(0);
  const [treeScroll, setTreeScroll] = useState(0);
  const [hexScroll, setHexScroll] = useState(0);

  useEffect(() => {
    if (highlight) setCursor(highlight.start);
  }, [highlight]);

  useEffect(() => {
    const offset = Math.max(0, Math.min(file.size, cursor - (cursor % 16) - 256));
    const length = Math.min(4096, Math.max(0, file.size - offset));
    let cancelled = false;
    if (length <= 0) {
      setBytes(new Uint8Array());
      setBase(offset);
      return;
    }
    load(offset, length).then((data) => {
      if (!cancelled) {
        setBytes(data);
        setBase(offset);
      }
    }).catch(() => {
      if (!cancelled) setBytes(new Uint8Array());
    });
    return () => {
      cancelled = true;
    };
  }, [cursor, file, load]);

  const rows = Math.ceil(bytes.length / 16);
  const rowH = 18;
  const viewH = 280;
  const treeStart = Math.max(0, Math.floor(treeScroll / rowH) - 2);
  const treeEnd = Math.min(flat.length, treeStart + Math.ceil(viewH / rowH) + 6);
  const hexStart = Math.max(0, Math.floor(hexScroll / rowH) - 2);
  const hexEnd = Math.min(rows, hexStart + Math.ceil(viewH / rowH) + 6);

  return (
    <div id="hex-panel" className="grid min-h-[320px] grid-cols-1 border border-border md:grid-cols-[280px_1fr]">
      <div className="border-b border-border md:border-b-0 md:border-r">
        <div className="px-3 py-2 text-[10px] uppercase tracking-[0.14em] text-muted-foreground">Box tree</div>
        <div className="h-[280px] overflow-auto" onScroll={(e) => setTreeScroll(e.currentTarget.scrollTop)}>
          <div style={{ height: flat.length * rowH, position: "relative" }}>
            {flat.slice(treeStart, treeEnd).map((row, i) => (
              <TreeRow
                key={row.node.id}
                row={row}
                top={(treeStart + i) * rowH}
                open={openIds.has(row.node.id)}
                active={highlight != null && row.node.offset === highlight.start}
                onToggle={() => {
                  setOpenIds((prev) => {
                    const next = new Set(prev);
                    if (next.has(row.node.id)) next.delete(row.node.id);
                    else next.add(row.node.id);
                    return next;
                  });
                }}
                onPick={() => {
                  setCursor(row.node.offset);
                  onJump(row.node.offset);
                }}
              />
            ))}
          </div>
        </div>
      </div>
      <div className="min-w-0">
        <div className="flex items-center gap-3 px-3 py-2 text-[11px] text-muted-foreground">
          <label className="font-mono">
            offset
            <input
              className="ml-2 w-28 border border-border bg-background px-1 py-0.5 font-mono text-foreground"
              value={formatHex(cursor)}
              onChange={(e) => {
                const n = Number.parseInt(e.target.value.replace(/^0x/i, ""), 16);
                if (Number.isFinite(n)) setCursor(Math.max(0, Math.min(file.size, n)));
              }}
            />
          </label>
          <input
            aria-label="File position"
            className="min-w-0 flex-1"
            type="range"
            min={0}
            max={Math.max(0, file.size)}
            value={Math.min(cursor, file.size)}
            onChange={(e) => setCursor(Number(e.target.value))}
          />
          {highlight && <span className="truncate text-warning">{highlight.label}</span>}
        </div>
        <div
          className="h-[280px] overflow-auto font-mono text-[11px] leading-[18px]"
          onScroll={(e) => setHexScroll(e.currentTarget.scrollTop)}
          onWheel={(e) => {
            if (e.shiftKey) return;
            e.preventDefault();
            setCursor((c) => Math.max(0, Math.min(file.size, c + Math.sign(e.deltaY) * 48)));
          }}
        >
          <div style={{ height: Math.max(rows, 1) * rowH, position: "relative" }}>
            {Array.from({ length: Math.max(0, hexEnd - hexStart) }, (_, i) => {
              const row = hexStart + i;
              const off = base + row * 16;
              const slice = bytes.subarray(row * 16, row * 16 + 16);
              return (
                <div key={off} className="absolute right-0 left-0 flex gap-3 px-3" style={{ top: row * rowH, height: rowH }}>
                  <span className="w-24 shrink-0 text-muted-foreground">{formatHex(off)}</span>
                  <span>
                    {Array.from(slice, (b, j) => {
                      const abs = off + j;
                      const hot = highlight != null && abs >= highlight.start && abs < highlight.end;
                      return (
                        <span key={abs} className={hot ? "bg-warning/30 text-foreground" : ""}>
                          {b.toString(16).padStart(2, "0")}{" "}
                        </span>
                      );
                    })}
                  </span>
                  <span className="text-muted-foreground">
                    {Array.from(slice, (b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join("")}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function TreeRow({
  row,
  top,
  open,
  active,
  onToggle,
  onPick,
}: {
  row: FlatBox;
  top: number;
  open: boolean;
  active: boolean;
  onToggle: () => void;
  onPick: () => void;
}) {
  return (
    <div className={`absolute right-0 left-0 flex items-center gap-1 pr-2 ${active ? "bg-accent" : ""}`} style={{ top, height: 18, paddingLeft: 8 + row.depth * 12 }}>
      {row.node.children.length ? (
        <button type="button" className="w-3 text-muted-foreground" onClick={onToggle} aria-label={open ? "Collapse" : "Expand"}>
          {open ? "▾" : "▸"}
        </button>
      ) : (
        <span className="w-3" />
      )}
      <button type="button" className="min-w-0 truncate text-left font-mono text-[11px]" onClick={onPick}>
        <span className="text-foreground">{row.node.kind}</span>
        <span className="ml-2 text-muted-foreground">{row.node.label}</span>
      </button>
    </div>
  );
}
