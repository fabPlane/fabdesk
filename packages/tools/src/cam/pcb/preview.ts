/**
 * Top-down preview of a PCB milling job, per side, in work coordinates (what the machine cuts; the
 * bottom side is shown mirrored, as it lies after the flip). The JSON model feeds the desktop view;
 * the SVG is written beside the G-code and returned to agents.
 */
import type { PcbPlan } from "./plan";
import type { PcbHoleKind, PcbMillOpKind, XY } from "./types";

export const PCB_OP_COLORS: Record<PcbMillOpKind | "rivet", string> = {
  isolation: "#38bdf8",
  drill: "#facc15",
  rivet: "#f472b6",
  hole_mill: "#fb923c",
  registration: "#a3e635",
  cutout: "#c084fc",
};

export type PcbPreviewHole = { x: number; y: number; d: number; kind: PcbHoleKind; rivet: boolean };

export type PcbPreviewOp = {
  id: string;
  kind: PcbMillOpKind;
  title: string;
  toolNumber: number;
  /** Feed moves as polylines (XY only). */
  cuts: XY[][];
  /** Cutout only: where the last lap rides over a tab. */
  tabs?: XY[][];
  holes: PcbPreviewHole[];
};

export type PcbPreviewModel = {
  schema: 1;
  kind: "pcb_mill";
  name: string;
  machine: { id: string; label: string; workAreaMm: { x: number; y: number; z: number } };
  stock: { w: number; h: number; thicknessMm: number };
  flip: { axis: "x" | "y"; at: number };
  board: XY[][];
  sides: Array<{ side: "top" | "bottom"; copper: XY[][]; ops: PcbPreviewOp[] }>;
  files: Array<{ name: string; title: string; side: "top" | "bottom"; opIds: string[] }>;
  tools: Array<{ number: number; name: string }>;
  warnings: string[];
};

const q = (n: number) => Math.round(n * 1000) / 1000;

export function pcbPreviewModel(plan: PcbPlan): PcbPreviewModel {
  const sides = plan.sides.map((side) => ({
    side,
    copper: (plan.copper[side] ?? []).map((r) => r.map(([x, y]): XY => [q(x), q(y)])),
    ops: plan.ops
      .filter((o) => o.side === side && o.segs.length)
      .map((o) => {
        const cuts: XY[][] = [];
        let cur: XY[] = [];
        let last: XY | null = null;
        for (const s of o.segs) {
          if (s.motion === "rapid") {
            if (cur.length > 1) cuts.push(cur);
            cur = [];
          } else {
            if (!cur.length && last) cur.push(last);
            if (!cur.length || cur[cur.length - 1]![0] !== q(s.x) || cur[cur.length - 1]![1] !== q(s.y)) cur.push([q(s.x), q(s.y)]);
          }
          last = [q(s.x), q(s.y)];
        }
        if (cur.length > 1) cuts.push(cur);
        return {
          id: o.id,
          kind: o.kind,
          title: o.title,
          toolNumber: o.toolNumber,
          cuts: o.kind === "drill" || o.kind === "registration" ? [] : cuts,
          holes: (o.holes ?? []).map((h) => ({ x: h.x, y: h.y, d: h.cutMm, kind: h.kind, rivet: h.rivet })),
          ...(o.tabs?.length ? { tabs: o.tabs.map((t) => t.map(([x, y]): XY => [q(x), q(y)])) } : {}),
        };
      }),
  }));
  return {
    schema: 1,
    kind: "pcb_mill",
    name: plan.name,
    machine: { id: plan.machine.id, label: plan.machine.label, workAreaMm: plan.machine.workAreaMm },
    stock: { w: plan.placement.stockW, h: plan.placement.stockH, thicknessMm: plan.settings.stock.thicknessMm },
    flip: { axis: plan.placement.flipAxis, at: plan.placement.flipAxis === "x" ? plan.placement.stockW / 2 : plan.placement.stockH / 2 },
    board: plan.boardRings,
    sides,
    files: plan.files.map((f) => ({ name: f.name, title: f.title, side: f.side, opIds: f.opIds })),
    tools: plan.tools.map((t) => ({ number: t.number, name: t.name })),
    warnings: plan.warnings,
  };
}

export function holeColor(h: PcbPreviewHole, kind: PcbMillOpKind): string {
  if (kind === "registration" || h.kind === "registration") return PCB_OP_COLORS.registration;
  if (h.rivet) return PCB_OP_COLORS.rivet;
  return kind === "hole_mill" ? PCB_OP_COLORS.hole_mill : PCB_OP_COLORS.drill;
}

/** Standalone SVG of one side. Y is flipped so +Y points up, like the machine's front view from above. */
export function pcbPreviewSvg(model: PcbPreviewModel, side: "top" | "bottom", kinds?: ReadonlySet<PcbMillOpKind>): string {
  const pad = 6;
  const W = model.stock.w + pad * 2;
  const H = model.stock.h + pad * 2;
  const scale = Math.min(900 / W, 600 / H);
  const tx = (x: number) => (x + pad) * scale;
  const ty = (y: number) => (model.stock.h - y + pad) * scale;
  const path = (r: XY[], close: boolean) => r.map(([x, y], i) => `${i ? "L" : "M"}${tx(x).toFixed(2)},${ty(y).toFixed(2)}`).join("") + (close ? "Z" : "");
  const s = model.sides.find((x) => x.side === side);
  const parts: string[] = [];
  parts.push(`<rect x="${tx(0)}" y="${ty(model.stock.h)}" width="${model.stock.w * scale}" height="${model.stock.h * scale}" fill="#3f2d14" stroke="#a16207" stroke-width="1"/>`);
  if (s) parts.push(`<path d="${s.copper.map((r) => path(r, true)).join("")}" fill="#b45309" fill-opacity="0.55" fill-rule="evenodd"/>`);
  const boardRings = side === "bottom" ? model.board.map((r) => r.map((p) => mirror(p, model))) : model.board;
  parts.push(`<path d="${boardRings.map((r) => path(r, true)).join("")}" fill="none" stroke="#e2e8f0" stroke-width="0.8" stroke-dasharray="4 3"/>`);
  const axis = model.flip.axis === "x"
    ? `<line x1="${tx(model.flip.at)}" y1="${ty(-pad / 2)}" x2="${tx(model.flip.at)}" y2="${ty(model.stock.h + pad / 2)}"`
    : `<line x1="${tx(-pad / 2)}" y1="${ty(model.flip.at)}" x2="${tx(model.stock.w + pad / 2)}" y2="${ty(model.flip.at)}"`;
  parts.push(`${axis} stroke="#a3e635" stroke-width="1" stroke-dasharray="2 4" opacity="0.8"/>`);
  for (const op of s?.ops ?? []) {
    if (kinds && !kinds.has(op.kind)) continue;
    const color = PCB_OP_COLORS[op.kind];
    if (op.cuts.length) parts.push(`<path d="${op.cuts.map((c) => path(c, false)).join("")}" fill="none" stroke="${color}" stroke-width="${op.kind === "isolation" ? 0.9 : 1.4}" stroke-linejoin="round"/>`);
    for (const h of op.holes) parts.push(`<circle cx="${tx(h.x).toFixed(2)}" cy="${ty(h.y).toFixed(2)}" r="${Math.max(1.2, (h.d / 2) * scale).toFixed(2)}" fill="${holeColor(h, op.kind)}" fill-opacity="0.85"/>`);
  }
  const w = W * scale;
  const h = H * scale + 28;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w.toFixed(0)} ${h.toFixed(0)}" width="${w.toFixed(0)}" height="${h.toFixed(0)}" role="img" aria-label="PCB milling preview, ${side}">
<rect width="100%" height="100%" fill="#0b1120"/>
<g>${parts.join("\n")}</g>
<text x="8" y="${(H * scale + 18).toFixed(0)}" fill="#e2e8f0" font-size="12" font-family="ui-sans-serif,system-ui">${esc(`${model.name} — ${side}${side === "bottom" ? " (mirrored, as cut after the flip)" : ""} — ${model.machine.label}`)}</text>
</svg>
`;
}

function mirror(p: XY, m: PcbPreviewModel): XY {
  return m.flip.axis === "x" ? [m.stock.w - p[0], p[1]] : [p[0], m.stock.h - p[1]];
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
