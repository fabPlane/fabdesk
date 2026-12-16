import { kid, kids, parseSexpr, type SNode } from "@fabdesk/board-workflow";
import { z } from "zod/v4";

export const drawing = z.strictObject({
  ref: z.string().min(1).max(180),
  side: z.enum(["F.Cu", "B.Cu"]),
  toleranceMm: z.number().nonnegative(),
  toleranceDeg: z.number().min(0).max(90).default(0.1),
  pads: z
    .array(
      z.strictObject({
        pad: z.string().min(1).max(80),
        x: z.number(),
        y: z.number(),
        axisDeg: z
          .number()
          .optional()
          .describe(
            "Long copper axis in board degrees, 0 horizontal, 90 vertical, modulo 180. Omit for center only.",
          ),
      }),
    )
    .min(1)
    .max(256),
});
type Drawing = z.infer<typeof drawing>;
type Point = { x: number; y: number };
const atom = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
const point = (n?: SNode) => ({ x: atom(n?.[1]), y: atom(n?.[2]) });
const valid = (p: Point) => Number.isFinite(p.x) && Number.isFinite(p.y);
const wrap = (n: number, m: number) => ((n % m) + m) % m;
const rotate = (p: Point, a: number) => ({
  x: p.x * Math.cos(a) + p.y * Math.sin(a),
  y: p.y * Math.cos(a) - p.x * Math.sin(a),
});
const offset = (a: Point, b: Point) => ({ x: a.x - b.x, y: a.y - b.y });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const mean = (ps: Point[]) => ({
  x: ps.reduce((n, p) => n + p.x, 0) / ps.length,
  y: ps.reduce((n, p) => n + p.y, 0) / ps.length,
});

// Least-squares rigid fit in KiCad's Y-down frame. Never reflect, scale or move the board.
function fit(local: Point[], target: Drawing) {
  if (local.length < 2) return;
  const from = mean(local),
    to = mean(target.pads);
  let dot = 0,
    cross = 0;
  for (const [i, p] of local.entries()) {
    const a = offset(p, from),
      b = offset(target.pads[i]!, to);
    dot += a.x * b.x + a.y * b.y;
    cross += a.y * b.x - a.x * b.y;
  }
  if (!Number.isFinite(dot + cross) || Math.hypot(dot, cross) < 1e-10) return;
  const angle = Math.atan2(cross, dot);
  const origin = offset(to, rotate(from, angle));
  const residuals = local.map((p, i) => distance(rotate(p, angle), offset(target.pads[i]!, origin)));
  const maxResidualMm = Math.max(...residuals);
  const rmsMm = Math.hypot(...residuals) / Math.sqrt(local.length);
  if (!valid(origin) || !Number.isFinite(rmsMm)) return;
  // Minimum RMS bounds every rigid pose's worst error from below.
  // A single bad least-squares residual alone is insufficient to prove incompatibility.
  if (rmsMm > target.toleranceMm + 1e-9) return { incompatible: { rmsMm, toleranceMm: target.toleranceMm } };
  if (maxResidualMm > target.toleranceMm + 1e-9) return;
  return { centerFit: { ...origin, rotation: wrap((angle * 180) / Math.PI, 360), maxResidualMm } };
}

function axis(pad: SNode) {
  const size = point(kid(pad, "size"));
  const at = kid(pad, "at");
  const angle = at?.[3] === undefined ? 0 : atom(at[3]);
  if (
    !valid(size) ||
    size.x <= 0 ||
    size.y <= 0 ||
    size.x === size.y ||
    !Number.isFinite(angle) ||
    !["rect", "roundrect", "oval"].includes(String(pad[3])) ||
    kid(pad, "padstack") ||
    kid(pad, "chamfer")
  )
    return;
  // Pad offsets are footprint-local. KiCad stores the child angle in board coordinates.
  return wrap(angle + (size.y > size.x ? 90 : 0), 180);
}

export function inspectMating(text: string, drawings: Drawing[]) {
  const root = parseSexpr(text);
  if (root[0] !== "kicad_pcb") throw Error("Expected a KiCad PCB");
  const fps = kids(root, "footprint");
  return drawings.map((target) => {
    const unknown = (reason: string) => ({ ref: target.ref, status: "unknown" as const, reason });
    const parts = fps.filter((fp) =>
      kids(fp, "property").some((p) => p[1] === "Reference" && p[2] === target.ref),
    );
    if (parts.length !== 1) return unknown("Missing or ambiguous reference");
    const fp = parts[0]!,
      tr = kid(fp, "transform");
    const at = tr ? kid(tr, "translate") : kid(fp, "at");
    const origin = point(at),
      angle = tr ? kid(tr, "rotate")?.[1] : at?.[3];
    const rotation = angle === undefined ? 0 : atom(angle);
    const side = kid(fp, "layer")?.[1];
    if (
      !valid(origin) ||
      !Number.isFinite(rotation) ||
      (side !== "F.Cu" && side !== "B.Cu") ||
      kid(tr ?? [], "scale")
        ?.slice(1)
        .some((v) => atom(v) !== 1)
    )
      return unknown("Unsupported transform");
    const pads = kids(fp, "pad");
    const local: Point[] = [];
    const seen = new Set<string>();
    const contacts = [];
    for (const t of target.pads) {
      const matches = pads.filter((p) => p[1] === t.pad);
      if (matches.length !== 1 || seen.has(t.pad))
        return unknown("Missing or ambiguous pad " + t.pad);
      seen.add(t.pad);
      const p = matches[0]!,
        xy = point(kid(p, "at")),
        layers = kid(p, "layers");
      if (
        !valid(xy) ||
        !layers ||
        !layers.some((l) => l === side || l === "*.Cu" || l === "F&B.Cu") ||
        p[2] === "np_thru_hole"
      )
        return unknown("Unsupported copper geometry on pad " + t.pad);
      local.push(xy);
      const delta = rotate(xy, (rotation * Math.PI) / 180);
      const actual = { x: origin.x + delta.x, y: origin.y + delta.y };
      const axisDeg = axis(p);
      const errorMm = distance(t, actual);
      const errorDeg =
        t.axisDeg === undefined || axisDeg === undefined
          ? undefined
          : Math.abs(wrap(axisDeg - t.axisDeg + 90, 180) - 90);
      const status =
        errorMm > target.toleranceMm + 1e-9 ||
        (errorDeg !== undefined && errorDeg > target.toleranceDeg + 1e-9)
          ? "mismatch"
          : t.axisDeg !== undefined && axisDeg === undefined
            ? "unknown"
            : "match";
      contacts.push({ target: t, ...actual, axisDeg, errorMm, errorDeg, status });
    }
    const status =
      side !== target.side || contacts.some((c) => c.status === "mismatch")
        ? "mismatch"
        : contacts.some((c) => c.status === "unknown")
          ? "unknown"
          : "match";
    const solution =
      side === target.side && contacts.some((c) => c.errorMm > target.toleranceMm + 1e-9)
        ? fit(local, target)
        : undefined;
    const pose = solution?.centerFit;
    const placement = pose && contacts.every(({ target: t, axisDeg }) =>
      t.axisDeg === undefined || (axisDeg !== undefined &&
        Math.abs(wrap(axisDeg + pose.rotation - rotation - t.axisDeg + 90, 180) - 90) <= target.toleranceDeg + 1e-9))
      ? { reference: target.ref, position: { x: pose.x, y: pose.y }, rotation: pose.rotation }
      : undefined;
    return { ref: target.ref, side, expectedSide: target.side, status, contacts, centerFit: pose, incompatible: solution?.incompatible, placement };
  });
}

export function matingLines(rows: ReturnType<typeof inspectMating>) {
  return rows.flatMap((r) => {
    const title = `[MATING ${r.status}] ${r.ref}`;
    if ("reason" in r) return [title + " " + r.reason];
    const failures = r.contacts.filter((c) => c.status !== "match");
    const fit = r.centerFit;
    return [
      `${title} ${r.side} (expected ${r.expectedSide}), ${r.contacts.length} contacts, ${failures.length} outside tolerance or unknown`,
      ...failures
        .slice(0, 12)
        .map(
          (c) =>
            `${r.ref}.${c.target.pad}: center (${c.x.toFixed(4)}, ${c.y.toFixed(4)}) off by ${c.errorMm.toFixed(4)} mm${c.target.axisDeg === undefined ? "" : ", long axis " + (c.axisDeg?.toFixed(3) ?? "unknown") + "° expected " + c.target.axisDeg + "°"}`,
        ),
      ...(r.incompatible ? [
        `No rigid fit. Minimum RMS center error ${r.incompatible.rmsMm.toPrecision(5)} mm exceeds ${r.incompatible.toleranceMm} mm tolerance.`,
      ] : []),
      ...(r.placement ? [
        `Proposed pcb_place input ${JSON.stringify({ placements: [r.placement] })}. Check locks, clearance and routing before moving.`,
      ] : fit
        ? [
            `Center fit only: origin (${fit.x.toFixed(5)}, ${fit.y.toFixed(5)}) mm at ${fit.rotation.toFixed(5)}°. Recheck individual pad axes, clearance and routing after edits.`,
          ]
        : []),
    ];
  });
}
