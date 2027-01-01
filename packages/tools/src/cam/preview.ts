/** Per-operation toolpath preview: isometric SVG (rapid vs feed) and a PNG snapshot. */
import { deflateSync } from "node:zlib";
import type { CamBox, CamOperation, CamSolid, CamStock, CamToolpath } from "./types";

export const FEED_COLOR = "#1d4ed8";
export const RAPID_COLOR = "#ea580c";
export const STOCK_COLOR = "#94a3b8";
export const PART_COLOR = "#cbd5e1";

export function previewModel(
  solid: CamSolid,
  stock: CamStock,
  operations: CamOperation[],
  paths: CamToolpath[],
): CamPreviewModel {
  return {
    stock,
    part: solid.envelope,
    operations: operations.map((o) => ({
      id: o.id,
      title: o.title,
      kind: o.kind,
      segs: (paths.find((p) => p.operationId === o.id)?.segs ?? []).map((s) => ({
        motion: s.motion,
        x: s.x,
        y: s.y,
        z: s.z,
      })),
    })),
  };
}

export type CamPreviewModel = {
  stock: CamStock;
  part: CamBox;
  operations: Array<{
    id: string;
    title: string;
    kind: string;
    segs: Array<{ motion: string; x: number; y: number; z: number }>;
  }>;
};

export function previewSvg(model: CamPreviewModel, operationId?: string): string {
  const ops = operationId ? model.operations.filter((o) => o.id === operationId) : model.operations;
  const bounds = isoBounds(model);
  const pad = 24;
  const w = 640;
  const h = 420;
  const sx = (w - pad * 2) / bounds.w;
  const sy = (h - pad * 2) / bounds.h;
  const s = Math.min(sx, sy);
  const tx = (p: { x: number; y: number; z: number }) => pad + (iso(p).x - bounds.xmin) * s;
  const ty = (p: { x: number; y: number; z: number }) => pad + (iso(p).y - bounds.ymin) * s;
  const box = (b: CamBox, stroke: string, dash?: boolean) => {
    const corners = boxCorners(b).map((c) => `${tx(c).toFixed(1)},${ty(c).toFixed(1)}`);
    return `<polygon points="${corners.join(" ")}" fill="none" stroke="${stroke}" stroke-width="1.2"${dash ? ' stroke-dasharray="4 3"' : ""}/>`;
  };
  const lines: string[] = [];
  lines.push(box(model.stock, STOCK_COLOR, true));
  lines.push(box(model.part, PART_COLOR));
  for (const op of ops) {
    let prev: { x: number; y: number; z: number } | null = null;
    for (const seg of op.segs) {
      if (prev) {
        const color = seg.motion === "rapid" ? RAPID_COLOR : FEED_COLOR;
        lines.push(
          `<line x1="${tx(prev).toFixed(1)}" y1="${ty(prev).toFixed(1)}" x2="${tx(seg).toFixed(1)}" y2="${ty(seg).toFixed(1)}" stroke="${color}" stroke-width="${seg.motion === "rapid" ? 1 : 1.6}" opacity="${seg.motion === "rapid" ? 0.7 : 1}"/>`,
        );
      }
      prev = seg;
    }
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="Toolpath preview">
  <rect width="100%" height="100%" fill="#0f172a"/>
  <text x="16" y="20" fill="#e2e8f0" font-size="12" font-family="ui-sans-serif,system-ui">3-axis toolpath — blue feed, orange rapid</text>
  <text x="16" y="38" fill="#94a3b8" font-size="11" font-family="ui-sans-serif,system-ui">${escapeXml(ops.map((o) => o.title).join(" · ") || "all operations")}</text>
  ${lines.join("\n  ")}
</svg>
`;
}

export function previewPng(model: CamPreviewModel, operationId?: string): Uint8Array {
  const ops = operationId ? model.operations.filter((o) => o.id === operationId) : model.operations;
  const w = 480;
  const h = 320;
  const pixels = new Uint8Array(w * h * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 15;
    pixels[i + 1] = 23;
    pixels[i + 2] = 42;
    pixels[i + 3] = 255;
  }
  const xmin = model.stock.xmin - 2;
  const xmax = model.stock.xmax + 2;
  const ymin = model.stock.ymin - 2;
  const ymax = model.stock.ymax + 2;
  const sx = (x: number) => Math.round(((x - xmin) / (xmax - xmin)) * (w - 20) + 10);
  const sy = (y: number) => Math.round((1 - (y - ymin) / (ymax - ymin)) * (h - 20) + 10);
  strokeRect(pixels, w, h, sx(model.stock.xmin), sy(model.stock.ymax), sx(model.stock.xmax), sy(model.stock.ymin), [148, 163, 184]);
  strokeRect(pixels, w, h, sx(model.part.xmin), sy(model.part.ymax), sx(model.part.xmax), sy(model.part.ymin), [203, 213, 225]);
  for (const op of ops) {
    let prev: { x: number; y: number } | null = null;
    for (const seg of op.segs) {
      const color: [number, number, number] = seg.motion === "rapid" ? [234, 88, 12] : [29, 78, 216];
      if (prev) strokeLine(pixels, w, h, sx(prev.x), sy(prev.y), sx(seg.x), sy(seg.y), color);
      prev = seg;
    }
  }
  return encodePng(w, h, pixels);
}

function iso(p: { x: number; y: number; z: number }): { x: number; y: number } {
  return { x: (p.x - p.y) * Math.cos(Math.PI / 6), y: (p.x + p.y) * Math.sin(Math.PI / 6) - p.z };
}

function boxCorners(b: CamBox): Array<{ x: number; y: number; z: number }> {
  return [
    { x: b.xmin, y: b.ymin, z: b.zmin },
    { x: b.xmax, y: b.ymin, z: b.zmin },
    { x: b.xmax, y: b.ymax, z: b.zmin },
    { x: b.xmin, y: b.ymax, z: b.zmin },
    { x: b.xmin, y: b.ymin, z: b.zmax },
    { x: b.xmax, y: b.ymin, z: b.zmax },
    { x: b.xmax, y: b.ymax, z: b.zmax },
    { x: b.xmin, y: b.ymax, z: b.zmax },
  ];
}

function isoBounds(model: CamPreviewModel): { xmin: number; ymin: number; w: number; h: number } {
  const pts = [...boxCorners(model.stock), ...boxCorners(model.part)].map(iso);
  for (const op of model.operations) for (const s of op.segs) pts.push(iso(s));
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const xmin = Math.min(...xs);
  const xmax = Math.max(...xs);
  const ymin = Math.min(...ys);
  const ymax = Math.max(...ys);
  return { xmin, ymin, w: Math.max(1, xmax - xmin), h: Math.max(1, ymax - ymin) };
}

function strokeRect(
  px: Uint8Array,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rgb: [number, number, number],
): void {
  strokeLine(px, w, h, x0, y0, x1, y0, rgb);
  strokeLine(px, w, h, x1, y0, x1, y1, rgb);
  strokeLine(px, w, h, x1, y1, x0, y1, rgb);
  strokeLine(px, w, h, x0, y1, x0, y0, rgb);
}

function strokeLine(
  px: Uint8Array,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rgb: [number, number, number],
): void {
  const n = Math.max(1, Math.hypot(x1 - x0, y1 - y0) | 0);
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const x = Math.round(x0 + (x1 - x0) * t);
    const y = Math.round(y0 + (y1 - y0) * t);
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    const o = (y * w + x) * 4;
    px[o] = rgb[0];
    px[o + 1] = rgb[1];
    px[o + 2] = rgb[2];
    px[o + 3] = 255;
  }
}

function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  writeU32(ihdr, 0, width);
  writeU32(ihdr, 4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const chunks = [pngChunk("IHDR", ihdr), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", new Uint8Array())];
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const out = new Uint8Array(sig.length + chunks.reduce((n, c) => n + c.length, 0));
  out.set(sig, 0);
  let o = sig.length;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  writeU32(chunk, 0, data.length);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(data, 8);
  const crcSrc = chunk.subarray(4, 8 + data.length);
  writeU32(chunk, 8 + data.length, crc32(crcSrc));
  return chunk;
}

function writeU32(buf: Uint8Array, o: number, n: number): void {
  buf[o] = (n >>> 24) & 255;
  buf[o + 1] = (n >>> 16) & 255;
  buf[o + 2] = (n >>> 8) & 255;
  buf[o + 3] = n & 255;
}

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
