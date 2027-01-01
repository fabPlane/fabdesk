/**
 * Read the files a 2-layer PCB job needs: top and bottom copper Gerbers, the board outline Gerber and
 * Excellon drill files. Files are recognised by their Gerber X2 / Excellon file-function attribute,
 * then by the usual KiCad file names.
 */
import { release } from "@fabdesk/board-workflow";
import type { PcbSlot, XY } from "./types";

export type PcbFileRole = "top" | "bottom" | "outline" | "drill" | "ignore";

export function classifyPcbFile(name: string, text: string): PcbFileRole {
  const lower = name.toLowerCase();
  const ff = /%TF\.FileFunction,([^*]*)\*%/.exec(text)?.[1] ?? /TF\.FileFunction,([^\r\n]*)/.exec(text)?.[1];
  if (ff) {
    if (/^Copper,L1,Top/i.test(ff)) return "top";
    if (/^Copper,L\d+,Bot/i.test(ff)) return "bottom";
    if (/^Copper,/i.test(ff)) return "ignore"; // inner layers: not millable on a 2-layer blank
    if (/^Profile/i.test(ff)) return "outline";
    if (/^(Plated|NonPlated),/i.test(ff)) return "drill";
    return "ignore";
  }
  if (/\.(drl|xln|exc|txt)$/.test(lower) && /^M48\s*$/m.test(text)) return "drill";
  if (/(f[_.]cu|\.gtl$|top[_-]?copper|\.cmp$)/.test(lower)) return "top";
  if (/(b[_.]cu|\.gbl$|bottom[_-]?copper|\.sol$)/.test(lower)) return "bottom";
  if (/(edge[_.]cuts|\.gm1$|\.gko$|outline|profile)/.test(lower)) return "outline";
  return "ignore";
}

export type ExcellonHole = { x: number; y: number; d: number; plated: boolean; fn: "via" | "component" | "mounting" | null };

export type ExcellonFile = { holes: ExcellonHole[]; slots: PcbSlot[]; plated: boolean | null; warnings: string[] };

/**
 * Excellon reader: METRIC or INCH, decimal or implied-decimal coordinates (leading or trailing zeros),
 * tool table with KiCad `TA.AperFunction` comments (ViaDrill / ComponentDrill / MechanicalDrill),
 * drilled holes, and G85 or routed (G00/G01, M15/M16) slots.
 */
export function readExcellon(text: string): ExcellonFile {
  const warnings: string[] = [];
  const ff = /TF\.FileFunction,([^\r\n]*)/.exec(text)?.[1] ?? "";
  const filePlated = /^Plated/i.test(ff) ? true : /^NonPlated/i.test(ff) ? false : null;
  let unit = 1;
  /** Implied-decimal numbers: which side lost its zeros. */
  let pad: "start" | "end" = "start";
  let intDigits = 3;
  let decDigits = 3;
  const fmt = /FORMAT=\{(\d+):(\d+)/.exec(text);
  const tools = new Map<string, { d: number; fn: ExcellonHole["fn"]; plated: boolean | null }>();
  let pendingFn: ExcellonHole["fn"] = null;
  let pendingPlated: boolean | null = null;
  let cur: { d: number; fn: ExcellonHole["fn"]; plated: boolean | null } | null = null;
  const holes: ExcellonHole[] = [];
  const slots: PcbSlot[] = [];
  let x = 0;
  let y = 0;
  let routeFrom: XY | null = null;
  let toolDown = false;
  const num = (raw: string): number => {
    if (raw.includes(".")) return Number(raw) * unit;
    const neg = raw.startsWith("-");
    let digits = raw.replace(/^[-+]/, "");
    const total = intDigits + decDigits;
    digits = pad === "end" ? digits.padEnd(total, "0") : digits.padStart(total, "0");
    const v = Number(digits.slice(0, digits.length - decDigits) + "." + digits.slice(digits.length - decDigits));
    return (neg ? -v : v) * unit;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith(";")) {
      const fnm = /TA\.AperFunction,(Plated|NonPlated),[^,]*,(\w+)/.exec(line);
      if (fnm) {
        pendingPlated = fnm[1] === "Plated";
        pendingFn = /Via/i.test(fnm[2]!) ? "via" : /Component/i.test(fnm[2]!) ? "component" : "mounting";
      }
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = /^(METRIC|INCH)(?:,(LZ|TZ))?(?:,(0+)\.(0+))?/.exec(line))) {
      unit = m[1] === "INCH" ? 25.4 : 1;
      // LZ / TZ name the zeros that are kept: LZ keeps leading zeros, so trailing ones were dropped.
      if (m[2]) pad = m[2] === "LZ" ? "end" : "start";
      if (m[3] && m[4]) {
        intDigits = m[3].length;
        decDigits = m[4].length;
      } else if (fmt) {
        intDigits = Number(fmt[1]);
        decDigits = Number(fmt[2]);
      } else if (m[1] === "INCH") {
        intDigits = 2;
        decDigits = 4;
      }
      continue;
    }
    if (line === "M71") {
      unit = 1;
      continue;
    }
    if (line === "M72") {
      unit = 25.4;
      continue;
    }
    if ((m = /^T(\d+)(?:F[\d.]+|S[\d.]+)*C([\d.]+)/.exec(line))) {
      tools.set(String(Number(m[1])), { d: Number(m[2]) * unit, fn: pendingFn, plated: pendingPlated ?? filePlated });
      pendingFn = null;
      pendingPlated = null;
      continue;
    }
    if ((m = /^T(\d+)$/.exec(line))) {
      cur = Number(m[1]) === 0 ? null : (tools.get(String(Number(m[1]))) ?? null);
      if (Number(m[1]) !== 0 && !cur) warnings.push(`Tool T${m[1]} is used but not defined.`);
      continue;
    }
    if (line === "M15") {
      toolDown = true;
      continue;
    }
    if (line === "M16" || line === "M17") {
      toolDown = false;
      routeFrom = null;
      continue;
    }
    const g85 = /^X([-+\d.]+)Y([-+\d.]+)G85X([-+\d.]+)Y([-+\d.]+)$/.exec(line);
    if (g85 && cur) {
      slots.push({ a: [num(g85[1]!), num(g85[2]!)], b: [num(g85[3]!), num(g85[4]!)], widthMm: cur.d });
      continue;
    }
    const mv = /^(G0[01])?(?:X([-+\d.]+))?(?:Y([-+\d.]+))?$/.exec(line);
    if (mv && (mv[2] !== undefined || mv[3] !== undefined)) {
      if (mv[2] !== undefined) x = num(mv[2]);
      if (mv[3] !== undefined) y = num(mv[3]);
      if (!cur) continue;
      if (mv[1] === "G00") {
        routeFrom = [x, y];
        continue;
      }
      if (mv[1] === "G01" || (toolDown && routeFrom)) {
        if (routeFrom) slots.push({ a: routeFrom, b: [x, y], widthMm: cur.d });
        routeFrom = [x, y];
        continue;
      }
      holes.push({ x, y, d: round4(cur.d), plated: cur.plated ?? filePlated ?? true, fn: cur.fn });
    }
  }
  return { holes, slots, plated: filePlated, warnings };
}

/** Closed outline loops from a profile Gerber (draws and arcs chained end to end). */
export function outlineLoops(text: string, tol = 0.02): { loops: XY[][]; open: number } {
  const g = release.parseGerber(text);
  const pieces: XY[][] = [];
  for (const o of g.objects) {
    if (o.kind === "draw") {
      const pts: XY[] = [o.a];
      if (o.arc) pts.push(...(release.tessellateArc(o.a, o.b, o.arc.cx, o.arc.cy, o.arc.cw) as XY[]));
      else pts.push(o.b);
      if (pts.length >= 2) pieces.push(pts);
    } else if (o.kind === "region") {
      const pts: XY[] = [o.start];
      let c: XY = o.start;
      for (const s of o.segs) {
        const e: XY = [s.x, s.y];
        if ("cx" in s) pts.push(...(release.tessellateArc(c, e, s.cx, s.cy, s.cw) as XY[]));
        else pts.push(e);
        c = e;
      }
      pieces.push(pts);
    }
  }
  const near = (a: XY, b: XY) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= tol;
  const loops: XY[][] = [];
  let open = 0;
  const pool = pieces.slice();
  while (pool.length) {
    let chain = pool.shift()!;
    let grown = true;
    while (grown && !near(chain[0]!, chain[chain.length - 1]!)) {
      grown = false;
      const end = chain[chain.length - 1]!;
      for (let i = 0; i < pool.length; i++) {
        const p = pool[i]!;
        if (near(p[0]!, end)) chain = chain.concat(p.slice(1));
        else if (near(p[p.length - 1]!, end)) chain = chain.concat(p.slice(0, -1).reverse());
        else continue;
        pool.splice(i, 1);
        grown = true;
        break;
      }
    }
    if (chain.length >= 4 && near(chain[0]!, chain[chain.length - 1]!)) loops.push(chain);
    else open++;
  }
  return { loops, open };
}

export function ringArea(pts: readonly XY[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % pts.length]!;
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

function round4(n: number): number {
  return Math.round(n * 1e4) / 1e4;
}
