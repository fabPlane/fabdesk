/**
 * Vertical cylindrical holes from an ISO-10303-21 (STEP) B-rep, following the entity references
 * so each radius is paired with its own axis:
 * ADVANCED_FACE → CYLINDRICAL_SURFACE → AXIS2_PLACEMENT_3D (centre and axis direction), and the
 * face's edge loops → EDGE_CURVE → CIRCLE (angular extent and Z range).
 *
 * A cylinder counts as a hole only when it is reliably one: its axis is vertical, every face on it
 * is concave (the face normal points at the axis, ADVANCED_FACE same_sense .F.), the faces together
 * go all the way round (360°), and it opens at the part's top. Anything else — rounded outer
 * corners, half-round slot ends, tilted holes, holes reached only from below — is left out and
 * reported, so the plan never drills material that is not a hole in the design.
 */

type Arg = number | string | { ref: number } | { enum: string } | Arg[] | null;
type Entity = { type: string; args: Arg[] };

export type StepHole = {
  x: number;
  y: number;
  radius: number;
  zTop: number;
  zBottom: number;
};

export type StepHoleScan = { holes: StepHole[]; skipped: string[] };

/** Parses the DATA section into simple entities. Complex (multi-type) entities are skipped. */
export function parseStepEntities(text: string): Map<number, Entity> {
  const out = new Map<number, Entity>();
  const start = text.search(/\bDATA\s*;/i);
  let i = start < 0 ? 0 : start;
  const n = text.length;
  while (i < n) {
    const hash = text.indexOf("#", i);
    if (hash < 0) break;
    const m = /^#(\d+)\s*=\s*/.exec(text.slice(hash, hash + 32));
    if (!m) {
      i = hash + 1;
      continue;
    }
    // Read to the terminating semicolon outside strings and parentheses.
    let j = hash + m[0].length;
    let depth = 0;
    let inStr = false;
    for (; j < n; j++) {
      const c = text[j]!;
      if (inStr) {
        if (c === "'") {
          if (text[j + 1] === "'") j++;
          else inStr = false;
        }
      } else if (c === "'") inStr = true;
      else if (c === "(") depth++;
      else if (c === ")") depth--;
      else if (c === ";" && depth === 0) break;
    }
    const body = text.slice(hash + m[0].length, j).trim();
    i = j + 1;
    const tm = /^([A-Z_][A-Z0-9_]*)\s*\(/i.exec(body);
    if (!tm || !body.endsWith(")")) continue;
    const args = parseArgs(body.slice(tm[0].length, -1));
    if (args) out.set(Number(m[1]), { type: tm[1]!.toUpperCase(), args });
  }
  return out;
}

function parseArgs(src: string): Arg[] | null {
  let i = 0;
  const list = (): Arg[] => {
    const items: Arg[] = [];
    for (;;) {
      while (/\s/.test(src[i] ?? "")) i++;
      if (i >= src.length || src[i] === ")") break;
      items.push(value());
      while (/\s/.test(src[i] ?? "")) i++;
      if (src[i] === ",") i++;
    }
    return items;
  };
  const value = (): Arg => {
    const c = src[i];
    if (c === "(") {
      i++;
      const v = list();
      i++; // ")"
      return v;
    }
    if (c === "'") {
      let s = "";
      i++;
      while (i < src.length) {
        if (src[i] === "'" && src[i + 1] === "'") {
          s += "'";
          i += 2;
        } else if (src[i] === "'") {
          i++;
          break;
        } else s += src[i++];
      }
      return s;
    }
    const tok = /^[^,()]+/.exec(src.slice(i))?.[0] ?? "";
    i += tok.length;
    // A typed value such as LENGTH_MEASURE(1.E-07): keep its inner list.
    if (src[i] === "(") {
      i++;
      const v = list();
      i++;
      return v;
    }
    const t = tok.trim();
    if (t.startsWith("#")) return { ref: Number(t.slice(1)) };
    if (t.startsWith(".") && t.endsWith(".")) return { enum: t.slice(1, -1).toUpperCase() };
    if (t === "$" || t === "*") return null;
    const num = Number(t);
    return Number.isFinite(num) ? num : t;
  };
  try {
    return list();
  } catch {
    return null;
  }
}

const isRef = (a: Arg | undefined): a is { ref: number } => typeof a === "object" && a !== null && !Array.isArray(a) && "ref" in a;
const isEnum = (a: Arg | undefined): a is { enum: string } => typeof a === "object" && a !== null && !Array.isArray(a) && "enum" in a;

type Vec = [number, number, number];

export function findStepHoles(text: string, zmin: number, zmax: number): StepHoleScan {
  const ents = parseStepEntities(text);
  const get = (a: Arg | undefined, type?: string): Entity | undefined => {
    if (!isRef(a)) return undefined;
    const e = ents.get(a.ref);
    return e && (!type || e.type === type) ? e : undefined;
  };
  const point = (a: Arg | undefined): Vec | undefined => {
    const e = get(a, "CARTESIAN_POINT");
    const c = e?.args[1];
    if (!Array.isArray(c) || c.length < 3 || !c.every((v) => typeof v === "number")) return undefined;
    return [c[0] as number, c[1] as number, c[2] as number];
  };
  const direction = (a: Arg | undefined): Vec | undefined => {
    const e = get(a, "DIRECTION");
    const c = e?.args[1];
    if (!Array.isArray(c) || c.length < 3 || !c.every((v) => typeof v === "number")) return undefined;
    const [x, y, z] = c as number[];
    const l = Math.hypot(x!, y!, z!) || 1;
    return [x! / l, y! / l, z! / l];
  };
  const placement = (a: Arg | undefined): { at: Vec; axis: Vec } | undefined => {
    const e = get(a, "AXIS2_PLACEMENT_3D");
    const at = point(e?.args[1]);
    if (!e || !at) return undefined;
    return { at, axis: direction(e.args[2]) ?? [0, 0, 1] };
  };
  const vertex = (a: Arg | undefined): Vec | undefined => point(get(a, "VERTEX_POINT")?.args[1]);

  type Group = { x: number; y: number; radius: number; span: number; zLo: number; zHi: number; convex: boolean; incomplete: boolean };
  const groups = new Map<string, Group>();
  const skipped: string[] = [];
  const TAU = Math.PI * 2;
  const ccw = (from: number, to: number) => {
    const d = (to - from) % TAU;
    return d < 0 ? d + TAU : d;
  };

  for (const [id, face] of ents) {
    if (face.type !== "ADVANCED_FACE") continue;
    const surf = get(face.args[2], "CYLINDRICAL_SURFACE");
    if (!surf) continue;
    const place = placement(surf.args[1]);
    const radius = surf.args[2];
    if (!place || typeof radius !== "number") {
      skipped.push(`cylinder face #${id}: unreadable placement`);
      continue;
    }
    if (Math.abs(Math.abs(place.axis[2]) - 1) > 1e-6) {
      skipped.push(`cylinder r ${round3(radius)} mm at ${round3(place.at[0])}, ${round3(place.at[1])}, ${round3(place.at[2])}: axis not vertical`);
      continue;
    }
    const [cx, cy] = place.at;
    const key = `${round3(cx)},${round3(cy)},${round3(radius)}`;
    const g = groups.get(key) ?? { x: cx, y: cy, radius, span: 0, zLo: Infinity, zHi: -Infinity, convex: false, incomplete: false };
    groups.set(key, g);
    const sameSense = isEnum(face.args[3]) ? face.args[3].enum === "T" : true;
    if (sameSense) g.convex = true; // face normal points away from the axis: a boss or a rounded outside corner
    // Arc sweep per circle (Z level): a face's edge at one height may be split into several arcs.
    const spanAtZ = new Map<number, number>();
    let sawCircle = false;
    const bounds = Array.isArray(face.args[1]) ? face.args[1] : [];
    for (const b of bounds) {
      const bound = get(b);
      const loop = get(bound?.args[1], "EDGE_LOOP");
      const edges = Array.isArray(loop?.args[1]) ? loop.args[1] : [];
      for (const oe of edges) {
        const edge = get(get(oe, "ORIENTED_EDGE")?.args[3], "EDGE_CURVE");
        if (!edge) continue;
        const s = vertex(edge.args[1]);
        const e = vertex(edge.args[2]);
        for (const v of [s, e]) {
          if (v) {
            g.zLo = Math.min(g.zLo, v[2]);
            g.zHi = Math.max(g.zHi, v[2]);
          }
        }
        const circle = get(edge.args[3], "CIRCLE");
        if (!circle) continue;
        const cp = placement(circle.args[1]);
        const cr = circle.args[2];
        if (!cp || typeof cr !== "number" || Math.abs(cr - radius) > 1e-4 || Math.hypot(cp.at[0] - cx, cp.at[1] - cy) > 1e-4) continue;
        if (!s || !e) continue;
        sawCircle = true;
        const closed = isRef(edge.args[1]) && isRef(edge.args[2]) && edge.args[1].ref === edge.args[2].ref;
        let sweep: number;
        if (closed || Math.hypot(s[0] - e[0], s[1] - e[1]) < 1e-6) sweep = TAU;
        else {
          const aS = Math.atan2(s[1] - cy, s[0] - cx);
          const aE = Math.atan2(e[1] - cy, e[0] - cx);
          const up = cp.axis[2] > 0;
          const edgeSense = isEnum(edge.args[4]) ? edge.args[4].enum === "T" : true;
          sweep = up === edgeSense ? ccw(aS, aE) : ccw(aE, aS);
        }
        const zKey = round3(cp.at[2]);
        spanAtZ.set(zKey, (spanAtZ.get(zKey) ?? 0) + sweep);
      }
    }
    if (!sawCircle) g.incomplete = true;
    g.span += Math.max(0, ...spanAtZ.values());
  }

  const holes: StepHole[] = [];
  const tol = 0.01;
  for (const g of groups.values()) {
    const where = `r ${round3(g.radius)} mm at ${round3(g.x)}, ${round3(g.y)}`;
    if (g.convex) continue; // outside of the part (rounded corner or boss), not a hole
    if (g.incomplete || g.span < Math.PI * 2 - 0.02) {
      skipped.push(`concave cylinder ${where}: only ${Math.round((g.span * 180) / Math.PI)}° round (slot end or fillet), not a hole`);
      continue;
    }
    if (!(g.zHi > g.zLo)) {
      skipped.push(`hole ${where}: no height`);
      continue;
    }
    if (g.zHi < zmax - tol) {
      skipped.push(`hole ${where}: does not open at the top face (Z ${round3(g.zHi)} < ${round3(zmax)})`);
      continue;
    }
    holes.push({ x: round3(g.x), y: round3(g.y), radius: round3(g.radius), zTop: round3(g.zHi), zBottom: round3(Math.max(zmin, g.zLo)) });
  }
  holes.sort((a, b) => a.x - b.x || a.y - b.y || a.radius - b.radius);
  return { holes, skipped };
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
