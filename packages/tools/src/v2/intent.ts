import { requirement } from "./requirements";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { relative } from "node:path";
import { z } from "zod/v4";
import { parseBoard, release, layout } from "@fabdesk/board-workflow";
import { jailPath } from "../fs";
import { ToolError } from "../registry";

const name = z.string().trim().min(1).max(160);
const positive = z.number().positive().max(10000);
const pair = z
  .strictObject({
    p: name,
    n: name,
    maxSkewMm: z.number().nonnegative().optional(),
    impedanceOhms: positive.optional(),
  })
  .refine(
    (p) => p.p !== p.n && (p.maxSkewMm !== undefined || p.impedanceOhms !== undefined),
    "Specify two different nets and a target",
  );
export const intentSchema = z
  .strictObject({
    source: z.string().trim().min(1).max(512),
    drillProfile: release.drillProfile.optional(),
    viaInPad: z.strictObject({ relocate: z.boolean().optional(), allow: z.boolean(), basis: z.string().trim().min(1).max(512) }).optional(),
    railAmps: z.record(name, positive).optional(),
    minWidthMm: z.record(name, positive).optional(),
    pairs: z.array(pair).max(100).optional(),
    rules: z.array(requirement).min(1).max(100).optional(),
    requirements: z
      .array(z.strictObject({ source: name, requirement: z.string().trim().min(1).max(512) }))
      .max(100)
      .optional(),
  })
  .refine(
    (i) => new Set(i.pairs?.flatMap((p) => [p.p, p.n])).size === (i.pairs?.length ?? 0) * 2,
    "Pair nets must be unique",
  );
export type Intent = z.infer<typeof intentSchema>;

export async function loadIntent(root: string, pcb: string) {
  const path = await jailPath(root, pcb.replace(/\.kicad_pcb$/i, ".intent.json"));
  const file = relative(root, path);
  const stat = await lstat(path).catch((e) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > 32768)
    throw new ToolError(file + " must be a regular JSON file up to 32 KiB", "invalid_args");
  const bytes = await readFile(path);
  try {
    const data = intentSchema.parse(JSON.parse(bytes.toString("utf8")));
    return { file, sha256: createHash("sha256").update(bytes).digest("hex"), data };
  } catch (e) {
    throw new ToolError("Invalid " + file + ": " + String(e).slice(0, 400), "invalid_args");
  }
}

export function reviewIntent(text: string, intent: Intent) {
  const board = parseBoard(layout.nameCopperNets(text).text);
  const stats = new Map<string, { width: number; length: number }>();
  for (const s of board.segments) {
    const prev = stats.get(s.net);
    stats.set(s.net, {
      width: Math.min(s.w, prev?.width ?? Infinity),
      length: (prev?.length ?? 0) + Math.hypot(s.b[0] - s.a[0], s.b[1] - s.a[1]),
    });
  }
  const checks: {
    kind: "minWidthMm" | "maxSkewMm";
    nets: string[];
    limit: number;
    actual: number | null;
    status: "unchecked" | "outside" | "within";
  }[] = [];
  function check(
    kind: "minWidthMm" | "maxSkewMm",
    nets: string[],
    limit: number,
    actual: number | null,
  ) {
    checks.push({
      kind,
      nets,
      limit,
      actual,
      status:
        actual === null
          ? "unchecked"
          : (kind === "minWidthMm" ? actual + 1e-6 < limit : actual > limit + 1e-6)
            ? "outside"
            : "within",
    });
  }
  for (const [net, limit] of Object.entries(intent.minWidthMm ?? {}))
    check("minWidthMm", [net], limit, stats.get(net)?.width ?? null);
  const manual = (intent.requirements ?? []).map((r) => r.requirement + " (" + r.source + ")");
  for (const { p, n, maxSkewMm, impedanceOhms } of intent.pairs ?? []) {
    const a = stats.get(p),
      b = stats.get(n);
    if (maxSkewMm !== undefined)
      check("maxSkewMm", [p, n], maxSkewMm, a && b ? Math.abs(a.length - b.length) : null);
    if (impedanceOhms !== undefined)
      manual.push(p + "/" + n + " impedance " + impedanceOhms + " Ω");
  }
  return {
    checks,
    manual,
    scope:
      "Straight track minima and per-net length differences only. Missing tracks, impedance and datasheet requirements need independent review.",
  };
}

export function repairMetrics(text: string, intent?: Intent) {
  const drill = release.screenDrills(text, intent?.drillProfile);
  if (drill.status === "profile_mismatch")
    throw new ToolError("Intent drill profile does not match board layers", "precondition");
  const metrics = new Map<string, number>();
  metrics.set("skipped drill items", drill.skippedCount);
  metrics.set("fill/cap", drill.viaProcess?.requireFillCap ?? Infinity);
  for (const m of drill.results) {
    if (m.limitMm === null) continue;
    metrics.set(m.rule, m.belowLimit ?? 0);
    metrics.set(m.rule + " deficit", Math.max(0, m.limitMm - m.minimumMm));
  }
  const checks = intent ? reviewIntent(text, intent).checks : [];
  for (const c of checks) {
    metrics.set(
      c.kind + JSON.stringify(c.nets),
      c.actual === null ? Infinity : c.status === "within" ? 0 : Math.abs(c.actual - c.limit),
    );
  }
  return { metrics, checks };
}

export function regressionsSince(
  before: ReturnType<typeof repairMetrics>,
  after: ReturnType<typeof repairMetrics>,
) {
  return [...after.metrics]
    .filter(([key, value]) => value > (before.metrics.get(key) ?? 0) + 1e-6)
    .map(([key]) => key);
}
