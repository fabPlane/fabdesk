/**
 * Drawing helpers for the PCB milling preview. The job data (preview model, saved settings, the
 * settings form) is DOM-independent and lives in `@fabdesk/client-core` (`pcb-mill.ts`); it is
 * re-exported here so the desktop keeps one import site.
 */
import type { PcbPreviewModel, PcbXY as XY } from "@fabdesk/client-core";

export {
  DEFAULT_PCB_MILL_FORM,
  formCutWidth,
  formFromSettings,
  parsePcbMillJob,
  parsePcbMillModel,
  pcbJobPrefix,
  settingsFromForm,
} from "@fabdesk/client-core";
export type { PcbMillForm, PcbOpKind, PcbPreviewHole, PcbPreviewModel, PcbPreviewOp, PcbXY } from "@fabdesk/client-core";

/** Layer toggles in the view. Rivet holes are drill holes flagged `rivet`, shown as their own layer. */
export type PcbLayer = "isolation" | "drill" | "rivet" | "registration" | "cutout";
export const PCB_LAYERS: ReadonlyArray<{ id: PcbLayer; label: string; color: string }> = [
  { id: "isolation", label: "Isolation", color: "#38bdf8" },
  { id: "drill", label: "Drills", color: "#facc15" },
  { id: "rivet", label: "Via rivets", color: "#f472b6" },
  { id: "registration", label: "Registration", color: "#a3e635" },
  { id: "cutout", label: "Cutout", color: "#c084fc" },
];
const LAYER_COLOR = Object.fromEntries(PCB_LAYERS.map((l) => [l.id, l.color])) as Record<PcbLayer, string>;

export type PcbDrawing = {
  width: number;
  height: number;
  stock: { x: number; y: number; w: number; h: number };
  copper: string;
  board: string;
  flipLine: { x1: number; y1: number; x2: number; y2: number };
  paths: Array<{ key: string; layer: PcbLayer; d: string; width: number }>;
  holes: Array<{ key: string; layer: PcbLayer; cx: number; cy: number; r: number; pin?: boolean }>;
  /** Tab spans on the cutout, drawn over it. */
  tabs: string;
  counts: Record<PcbLayer, number>;
};

/**
 * Screen geometry for one side, Y up, `scale` px per mm. The bottom side is in machine coordinates
 * (mirrored, as it is cut after the flip), so its board outline is mirrored too.
 */
export function drawPcbSide(model: PcbPreviewModel, side: "top" | "bottom", layers: ReadonlySet<PcbLayer>, scale = 8, pad = 4): PcbDrawing {
  const tx = (x: number) => (x + pad) * scale;
  const ty = (y: number) => (model.stock.h - y + pad) * scale;
  const path = (r: XY[], close: boolean) =>
    r.map(([x, y], i) => `${i ? "L" : "M"}${tx(x).toFixed(1)} ${ty(y).toFixed(1)}`).join("") + (close ? "Z" : "");
  const s = model.sides.find((x) => x.side === side);
  const mirror = ([x, y]: XY): XY => (model.flip.axis === "x" ? [model.stock.w - x, y] : [x, model.stock.h - y]);
  const board = (side === "bottom" ? model.board.map((r) => r.map(mirror)) : model.board).map((r) => path(r, true)).join("");
  const counts: Record<PcbLayer, number> = { isolation: 0, drill: 0, rivet: 0, registration: 0, cutout: 0 };
  const paths: PcbDrawing["paths"] = [];
  const holes: PcbDrawing["holes"] = [];
  for (const op of s?.ops ?? []) {
    const layer: PcbLayer = op.kind === "hole_mill" ? "drill" : op.kind;
    if (op.cuts.length && op.kind !== "hole_mill") {
      counts[layer] += 1;
      if (layers.has(layer)) paths.push({ key: op.id, layer, d: op.cuts.map((c) => path(c, false)).join(""), width: op.kind === "isolation" ? 1 : 1.6 });
    }
    op.holes.forEach((h, i) => {
      const hl: PcbLayer = h.kind === "registration" ? "registration" : h.rivet ? "rivet" : "drill";
      counts[hl] += 1;
      if (layers.has(hl)) holes.push({ key: `${op.id}-${i}`, layer: hl, cx: tx(h.x), cy: ty(h.y), r: Math.max(1.5, (h.d / 2) * scale) });
    });
  }
  // After the flip the board sits on the registration pins: show them (outlined) on the bottom view.
  if (side === "bottom" && layers.has("registration")) {
    for (const top of model.sides.find((x) => x.side === "top")?.ops ?? []) {
      top.holes.forEach((h, i) => {
        if (h.kind === "registration") holes.push({ key: `pin-${i}`, layer: "registration", cx: tx(h.x), cy: ty(h.y), r: Math.max(1.5, (h.d / 2) * scale), pin: true });
      });
    }
  }
  const tabs = layers.has("cutout")
    ? (s?.ops ?? []).flatMap((o) => o.tabs ?? []).map((t) => path(t, false)).join("")
    : "";
  const at = model.flip.at;
  const flipLine =
    model.flip.axis === "x"
      ? { x1: tx(at), y1: ty(-pad / 2), x2: tx(at), y2: ty(model.stock.h + pad / 2) }
      : { x1: tx(-pad / 2), y1: ty(at), x2: tx(model.stock.w + pad / 2), y2: ty(at) };
  return {
    width: (model.stock.w + pad * 2) * scale,
    height: (model.stock.h + pad * 2) * scale,
    stock: { x: tx(0), y: ty(model.stock.h), w: model.stock.w * scale, h: model.stock.h * scale },
    copper: (s?.copper ?? []).map((r) => path(r, true)).join(""),
    board,
    flipLine,
    paths,
    holes,
    tabs,
    counts,
  };
}

export function layerColor(layer: PcbLayer): string {
  return LAYER_COLOR[layer];
}
