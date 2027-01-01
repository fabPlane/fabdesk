/**
 * G-code for Makera Carvera machines (Smoothieware-based firmware), written for operator review.
 *
 * Dialect (sources in `docs/fab-cam.md` and `CARVERA_AIR.sources`):
 * - mm only: `G21`; absolute `G90`; feed per minute `G94`; XY plane `G17`.
 * - `M6 T<n>` changes tool. The Air has no tool changer, so the machine stops in its Tool state for a
 *   manual change and then measures the tool on the tool setter; no `G43` is written.
 * - `M3 S<rpm>` / `M5` spindle. The firmware waits `spindle.delay_s` after M3 by itself.
 * - `M495 X Y A B I J H` is Makera's auto-level grid macro (only in `autoLevel.mode = "in_file"`).
 * - End with `M2`: `M30` does nothing on Carvera. `G28` is a clearance move there, so it is not used.
 * - Comments are whole-line `( … )`, never inside a probing line.
 */
import type { CamMachineProfile } from "@fabdesk/protocol";
import { CAM_SAFETY_BANNER } from "../types";
import type { PcbMillFile, PcbMillOp, PcbMillSettings, PcbMillTool, PcbSeg } from "./types";

export type MakeraPostInput = {
  machine: CamMachineProfile;
  boardName: string;
  file: PcbMillFile;
  ops: PcbMillOp[];
  tools: PcbMillTool[];
  settings: PcbMillSettings;
  flipLine: string;
  autoLevel?: { x: number; y: number; w: number; h: number; nx: number; ny: number } | undefined;
};

export function makeraNum(n: number): string {
  const v = Math.abs(n) < 5e-4 ? 0 : n;
  return v.toFixed(3).replace(/\.?0+$/, "");
}

export function postMakera(input: MakeraPostInput): string {
  const { machine, file, settings } = input;
  const clear = machine.clearanceZMm;
  const out: string[] = [];
  const c = (text: string) => out.push(`(${asciiComment(text)})`);
  c(CAM_SAFETY_BANNER);
  c(`fabPlane PCB milling - ${input.boardName} - ${file.name}: ${file.title}`);
  c(`machine ${machine.label} (${machine.model}), ${machine.controller} dialect, millimetres`);
  c(`work zero: X0 Y0 front-left corner of the blank, Z0 on the copper top`);
  c(`side: ${file.side}${file.side === "bottom" ? ` - mirrored, ${input.flipLine}` : ""}`);
  for (const step of file.before) c(`BEFORE RUNNING: ${step}`);
  for (const n of file.toolNumbers) {
    const t = input.tools.find((x) => x.number === n)!;
    c(`T${t.number} ${t.name}`);
  }
  out.push("G21", "G90", "G94", "G17");
  out.push(`G0 Z${makeraNum(clear)}`);

  // Probing only matters for isolation (shallow cuts that follow the copper surface).
  const al = input.ops.some((o) => o.kind === "isolation") ? input.autoLevel : undefined;
  if (al && settings.autoLevel.mode === "in_file") {
    c(`AUTO-LEVEL: probe a ${al.nx} x ${al.ny} grid over ${makeraNum(al.w)} x ${makeraNum(al.h)} mm with the wireless probe T${machine.probeTool}`);
    c(`the machine asks for the probe; it applies Z compensation for the rest of this file`);
    out.push(`M495 X${makeraNum(al.x)} Y${makeraNum(al.y)} A${makeraNum(al.w)} B${makeraNum(al.h)} I${al.nx} J${al.ny} H${makeraNum(settings.autoLevel.probeHeightMm)}`);
    out.push(`G0 Z${makeraNum(clear)}`);
  } else if (al && settings.autoLevel.mode === "controller") {
    c(`AUTO-LEVEL recommended: in Makera Controller tick Auto Leveling, grid ${al.nx} x ${al.ny} over X${makeraNum(al.x)} Y${makeraNum(al.y)} size ${makeraNum(al.w)} x ${makeraNum(al.h)} mm`);
  }

  let tool = -1;
  let spindle = 0;
  for (const op of input.ops) {
    if (!op.segs.length) continue;
    c(`op ${op.id}: ${op.title}`);
    if (op.toolNumber !== tool) {
      const t = input.tools.find((x) => x.number === op.toolNumber)!;
      if (spindle) out.push("M5");
      out.push(`G0 Z${makeraNum(clear)}`);
      c(`TOOL CHANGE: fit T${t.number} ${t.name}.${machine.atc ? "" : ` The ${machine.label} has no tool changer: the machine stops here for a manual change, then measures the tool.`}`);
      out.push(`M6 T${t.number}`);
      tool = op.toolNumber;
      spindle = 0;
    }
    if (spindle !== op.rpm) {
      out.push(`M3 S${Math.round(op.rpm)}`);
      spindle = op.rpm;
    }
    out.push(...motions(op.segs));
  }
  if (spindle) out.push("M5");
  out.push(`G0 Z${makeraNum(clear)}`);
  out.push(machine.programEnd);
  c(CAM_SAFETY_BANNER);
  return out.join("\n") + "\n";
}

/** Comment text the controller can show: ASCII only, no nested parentheses. */
export function asciiComment(text: string): string {
  return text
    .replace(/°/g, " deg")
    .replace(/[×]/g, "x")
    .replace(/[–—]/g, "-")
    .replace(/[()]/g, "")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/ {2,}/g, " ");
}

function motions(segs: readonly PcbSeg[]): string[] {
  const lines: string[] = [];
  let x: number | null = null;
  let y: number | null = null;
  let z: number | null = null;
  let f: number | null = null;
  for (const s of segs) {
    const words: string[] = [];
    // Rapids go up first, then across, so a rapid never drags the tool through the copper.
    if (s.motion === "rapid" && z !== null && s.z > z && (s.x !== x || s.y !== y)) {
      lines.push(`G0 Z${makeraNum(s.z)}`);
      z = s.z;
    }
    // ...and come down only after arriving above the target.
    if (s.motion === "rapid" && (z === null || s.z < z) && (s.x !== x || s.y !== y)) {
      lines.push(`G0 X${makeraNum(s.x)} Y${makeraNum(s.y)}`, `G0 Z${makeraNum(s.z)}`);
      x = s.x;
      y = s.y;
      z = s.z;
      continue;
    }
    if (s.x !== x) words.push(`X${makeraNum(s.x)}`);
    if (s.y !== y) words.push(`Y${makeraNum(s.y)}`);
    if (s.z !== z) words.push(`Z${makeraNum(s.z)}`);
    if (!words.length) continue;
    if (s.motion === "rapid") lines.push(`G0 ${words.join(" ")}`);
    else {
      const feed: number | null = s.f ?? f;
      if (feed !== null && feed !== f) words.push(`F${Math.round(feed)}`);
      f = feed;
      lines.push(`G1 ${words.join(" ")}`);
    }
    x = s.x;
    y = s.y;
    z = s.z;
  }
  return lines;
}

/** Dialect check for tests and for the job's own sanity pass. Returns problems, empty when clean. */
export function checkMakeraDialect(nc: string): string[] {
  const problems: string[] = [];
  const code = nc
    .split(/\r?\n/)
    .map((l) => l.replace(/\([^)]*\)/g, "").trim())
    .filter(Boolean);
  if (!nc.includes(CAM_SAFETY_BANNER)) problems.push("missing the verify-before-running banner");
  if (/[^\x0a\x0d\x20-\x7e]/.test(nc)) problems.push("non-ASCII characters in the program");
  if (!code.includes("G21")) problems.push("missing G21 (mm)");
  if (code.some((l) => /\bG20\b/.test(l))) problems.push("G20 (inch) is not used on Carvera");
  if (code.some((l) => /\bG28\b/.test(l))) problems.push("G28 is a clearance move on Carvera, not home");
  if (code.some((l) => /\bM30\b/.test(l))) problems.push("M30 does nothing on Carvera; end with M2");
  if (code.some((l) => /\bG43\b/.test(l))) problems.push("G43 is not used; the machine applies the measured tool length");
  if (code[code.length - 1] !== "M2") problems.push("program does not end with M2");
  for (const l of code) {
    if (/\bM6\b/.test(l) && !/^M6 T-?\d+$/.test(l)) problems.push(`tool change must be "M6 T<n>": ${l}`);
    if (/\bM3\b/.test(l) && !/^M3 S\d+$/.test(l)) problems.push(`spindle start must be "M3 S<rpm>": ${l}`);
  }
  // Spindle must be stopped before every tool change after the first.
  let on = false;
  for (const l of code) {
    if (/^M3\b/.test(l)) on = true;
    if (/^M5\b/.test(l)) on = false;
    if (/^M6\b/.test(l) && on) problems.push("tool change while the spindle is running");
  }
  return problems;
}
