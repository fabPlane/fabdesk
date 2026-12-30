/**
 * Post G-code for GRBL, LinuxCNC, and Fanuc-style controllers.
 * Every file starts with the verify-before-running banner. Nothing here talks to a machine.
 */
import { CAM_SAFETY_BANNER, type CamController, type CamOperation, type CamTool, type CamToolpath } from "./types";

export function postGcode(opts: {
  controller: CamController;
  partName: string;
  workZero: string;
  operations: CamOperation[];
  paths: CamToolpath[];
  tools: CamTool[];
  safeZMm: number;
}): string {
  const lines: string[] = [];
  lines.push(`(${CAM_SAFETY_BANNER})`);
  lines.push(`(fabPlane 3-axis CAM — ${opts.partName})`);
  lines.push(`(controller ${opts.controller}; work zero ${opts.workZero})`);
  lines.push(`(not streamed to a machine)`);
  for (const t of opts.tools) {
    lines.push(`(T${t.number} ${t.name} D${t.diameterMm} ${t.flutes}FL stickout ${t.stickoutMm}mm)`);
  }
  lines.push(...preamble(opts.controller, opts.safeZMm));
  let lastTool = 0;
  const byOp = new Map(opts.operations.map((o) => [o.id, o]));
  for (const path of opts.paths) {
    const op = byOp.get(path.operationId);
    if (!op) continue;
    lines.push(`(op ${op.id} ${op.title})`);
    if (path.toolNumber !== lastTool) {
      if (opts.controller === "makera" && lastTool !== 0) lines.push("M5", `G0 Z${fmt(opts.safeZMm)}`);
      lines.push(...toolChange(opts.controller, path.toolNumber, op.speeds.rpm));
      lastTool = path.toolNumber;
    }
    for (const seg of path.segs) {
      lines.push(motion(opts.controller, seg.motion, seg.x, seg.y, seg.z, seg.feedMmMin));
    }
  }
  lines.push(...epilogue(opts.controller, opts.safeZMm));
  lines.push(`(${CAM_SAFETY_BANNER})`);
  return lines.join("\n") + "\n";
}

function preamble(controller: CamController, safeZ: number): string[] {
  const common = ["G21", "G90", "G94", "G17"];
  if (controller === "grbl" || controller === "makera") return ["G21", "G90", "G94", "G17", `G0 Z${fmt(safeZ)}`];
  if (controller === "linuxcnc")
    return [...common, "G40", "G49", "G64 P0.02", `G0 Z${fmt(safeZ)}`];
  return [...common, "G40", "G49", "G80", `G0 Z${fmt(safeZ)}`];
}

function toolChange(controller: CamController, tool: number, rpm: number): string[] {
  const spin = `S${Math.round(rpm)}`;
  if (controller === "grbl") {
    return [`(tool change T${tool} — confirm cutter and length)`, `T${tool}`, "M6", `${spin} M3`];
  }
  if (controller === "makera") {
    // Carvera: M6 T<n>; the Air has no changer, so it pauses for a manual change and measures the tool. No G43.
    return [`(tool change T${tool} - manual on Carvera Air, the machine pauses and measures the tool)`, `M6 T${tool}`, `M3 ${spin}`];
  }
  if (controller === "linuxcnc") {
    return [`T${tool} M6`, `G43 H${tool}`, `${spin} M3`];
  }
  const t = String(tool).padStart(2, "0");
  return [`T${t}${t} M6`, `G43 H${tool}`, `${spin} M3`];
}

function motion(
  _controller: CamController,
  kind: "rapid" | "feed" | "plunge" | "arc",
  x: number,
  y: number,
  z: number,
  feed?: number,
): string {
  if (kind === "rapid") return `G0 X${fmt(x)} Y${fmt(y)} Z${fmt(z)}`;
  const f = feed !== undefined ? ` F${fmt(feed)}` : "";
  return `G1 X${fmt(x)} Y${fmt(y)} Z${fmt(z)}${f}`;
}

function epilogue(controller: CamController, safeZ: number): string[] {
  const end = [`G0 Z${fmt(safeZ)}`, "M5", "M30"];
  if (controller === "makera") return [`G0 Z${fmt(safeZ)}`, "M5", "M2"]; // M30 is a no-op on Carvera
  if (controller === "fanuc") return ["G80", "G49", ...end];
  if (controller === "linuxcnc") return ["G49", ...end];
  return end;
}

function fmt(n: number): string {
  const s = n.toFixed(3);
  return s.replace(/\.?0+$/, (m) => (m.startsWith(".") ? "" : m));
}

/** Walk G0/G1 XYZ words into points. Used by tests and the stock/gouge check. */
export function parseGcodeMoves(nc: string): Array<{ rapid: boolean; x: number; y: number; z: number }> {
  let x = 0;
  let y = 0;
  let z = 0;
  const out: Array<{ rapid: boolean; x: number; y: number; z: number }> = [];
  for (const raw of nc.split(/\r?\n/)) {
    const line = raw.replace(/\([^)]*\)/g, "").replace(/;.*$/, "").trim();
    if (!line) continue;
    const g = line.match(/\bG0*([01])\b/i);
    if (!g) {
      const xs = line.match(/\bX([-+]?\d*\.?\d+)/i);
      const ys = line.match(/\bY([-+]?\d*\.?\d+)/i);
      const zs = line.match(/\bZ([-+]?\d*\.?\d+)/i);
      if (xs) x = Number(xs[1]);
      if (ys) y = Number(ys[1]);
      if (zs) z = Number(zs[1]);
      continue;
    }
    const rapid = g[1] === "0";
    const xs = line.match(/\bX([-+]?\d*\.?\d+)/i);
    const ys = line.match(/\bY([-+]?\d*\.?\d+)/i);
    const zs = line.match(/\bZ([-+]?\d*\.?\d+)/i);
    if (xs) x = Number(xs[1]);
    if (ys) y = Number(ys[1]);
    if (zs) z = Number(zs[1]);
    out.push({ rapid, x, y, z });
  }
  return out;
}

export function gcodeHasSafetyBanner(nc: string): boolean {
  return nc.includes("VERIFY THIS PROGRAM ON THE MACHINE BEFORE RUNNING");
}
