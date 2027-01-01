import { viaEscapes } from "./via-escape";
import { type Intent, loadIntent, repairMetrics, regressionsSince } from "./intent";
import { pathInputs, pathPairs } from "./saved-board";
/**
 * Fabdesk v2 routing & durable job tools: `board_route` and `job_control`.
 *
 * Replaces v1's split routing engines (`route_run`/`route_*` + 27-action `board_route` + `board_job` +
 * `board_engines` + `board_edit.connect`) with ONE direct-engine routing tool supporting all 4 routers
 * (`freerouting`, `fab_router`, `krt`, `tracemaker`), seed-width preservation, side-by-side variants,
 * project-severity DRC scoring, `.kicad_pro` preservation, and ONE unified durable job controller.
 */
import { routerRuntime } from "../routers/runtime";
import { conflictingCopper, conflictIds, mergeConflictRepair } from "./conflicts";
import { release, routing } from "@fabdesk/board-workflow";
import { snapshotFromKicadPcb } from "@fabdesk/board-diff";
import { priorConvergence, recordConvergenceAttempt } from "../convergence-ledger";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { z } from "zod/v4";
import {
  kids,
  lastmile as L,
  layout,
  locateProject,
  parseBoard,
  parseSexpr,
  profile,
  readOperationInputs,
} from "@fabdesk/board-workflow";
import { addedFindingIndices, findingKey } from "../drc-changes";
import { adoptCandidate, designFileHashes, locksApprovalDescription } from "../board-adopt";
import {
  cancelDurableJob,
  getDurableJob,
  listDurableJobs,
  listInterruptedDurableJobs,
  runDurable,
  settled,
  stillRunning,
  unknownJobReason,
  waitJob,
} from "../durable";
import { inspectExternalKicadLocks } from "../kicad-locks";
import { reconcilePendingMutations, withMutationReceipt, withNewRouteStage } from "../mutation-kernel";
import { PROJECT_FILES, exists, jailPath, writeJson } from "../fs";
import { defineTool, mutationInputObject, ToolError, type ToolContext } from "../registry";
import { boardMemGiB, governor, routerFootprintFor } from "../resources";
import { runTraceMaker } from "../routers";
import { copperBoard, quality, copperChangeText, recordRemoval } from "../routing-quality";
import type { DrcViolation, KicadCli } from "../services";
import { layoutHost } from "../tools/board-host";
import { ensureEngineReadyWithConsent, type EngineReadyReceipt } from "./engine-setup";
import { ok, requireKicad, runLiveDrc } from "../tools/common";

type ConcreteRouter = "freerouting" | "fab_router" | "krt" | "tracemaker";

const RouterChoice = z.enum(["auto", "freerouting", "fab_router", "krt", "tracemaker"]);
const ConcreteRouterSchema = z.enum(["freerouting", "fab_router", "krt", "tracemaker"]);

const PerNetRule = mutationInputObject({
  net: z.string().min(1),
  widthMm: z.number().positive().optional(),
  viaDiameterMm: z.number().positive().optional(),
  viaDrillMm: z.number().positive().optional(),
});

const PairRule = mutationInputObject({
  p: z.string().min(1),
  n: z.string().min(1),
  widthMm: z.number().positive().optional(),
  gapMm: z.number().nonnegative().optional(),
  skewToleranceMm: z.number().nonnegative().optional(),
});

// Explicit rules own both legs. Inherited pairs never expand a scoped operation.
function routingPairs(
  explicit: z.infer<typeof PairRule>[] = [],
  saved: Intent["pairs"] = [],
  scope?: string[],
) {
  const claimed = new Set(explicit.flatMap(p => [p.p, p.n]));
  const pairs = explicit.map(rule => {
    const same = saved.find(p => (p.p === rule.p && p.n === rule.n) || (p.n === rule.p && p.p === rule.n));
    return same?.maxSkewMm !== undefined && rule.skewToleranceMm === undefined
      ? { ...rule, skewToleranceMm: same.maxSkewMm } : rule;
  });
  for (const { p, n, maxSkewMm } of saved) {
    if (claimed.has(p) || claimed.has(n)) continue;
    if (scope && (!scope.includes(p) || !scope.includes(n))) continue;
    pairs.push({ p, n, ...(maxSkewMm !== undefined ? { skewToleranceMm: maxSkewMm } : {}) });
  }
  return pairs;
}

const RouteVariant = mutationInputObject({
  label: z.string().min(1).max(60).optional(),
  router: ConcreteRouterSchema,
  freeroutingPasses: z.number().int().min(1).max(1000).optional(),
  widthMm: z.number().positive().optional(),
  layers: z.array(z.string().min(1)).min(1).max(160).optional(),
  krtGridMm: z.number().positive().optional(),
  krtViaCost: z.number().nonnegative().optional(),
});

// Keep per-object comparison data out of serialized tool replies.
const errorKeys = Symbol("DRC error identities");
type ScoreSummary = {
  [errorKeys]: string[];
  errors: number;
  warnings: number;
  unconnected: number;
  openNets: string[];
  unconnectedItems: DrcViolation[];
  shortIds?: string[];
  errorTypes: Record<string, number>;
};

export function inlineScore<T extends Pick<ScoreSummary, "unconnectedItems" | "openNets" | "shortIds">>(score: T) {
  const { unconnectedItems, openNets, shortIds } = score;
  if (unconnectedItems.length === 0 && openNets.length <= 20 && (shortIds?.length ?? 0) <= 20)
    return score;
  return {
    ...score,
    unconnectedItems: [] as DrcViolation[],
    openNets: openNets.slice(0, 20),
    ...(shortIds ? { shortIds: shortIds.slice(0, 20) } : {}),
    totals: { unconnectedItems: unconnectedItems.length, openNets: openNets.length, shortIds: shortIds?.length ?? 0 },
  };
}

function formatErrorBreakdown(errorTypes: Record<string, number> | undefined): string {
  if (!errorTypes) return "";
  const entries = Object.entries(errorTypes).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return "";
  const top = entries.slice(0, 4).map(([type, count]) => `${count} ${type}`);
  return ` (${top.join(", ")}${entries.length > 4 ? ", ..." : ""})`;
}

async function readCopperFile(pcbPath: string) {
  return copperBoard(await readFile(pcbPath, "utf8"));
}

async function stageBoardDir(
  sourceDir: string,
  sourceStem: string,
  sourcePcbName: string,
  stageDir: string,
  stageStem: string,
  stagePcbName: string,
): Promise<void> {
  // Stage only PCB, project settings, and design rules from the selected board's folder;
  // never copy .kicad_sch so routing adoption can never overwrite schematic edits.
  const pairs: Array<[string, string]> = [
    [sourcePcbName, stagePcbName],
    [`${sourceStem}.kicad_pro`, `${stageStem}.kicad_pro`],
    [`${sourceStem}.kicad_dru`, `${stageStem}.kicad_dru`],
  ];
  for (const [srcName, dstName] of pairs) {
    const src = join(sourceDir, srcName);
    if (await exists(src)) {
      await copyFile(src, join(stageDir, dstName));
    }
  }
}

async function finalizeStageNames(
  stageDir: string,
  stageStem: string,
  stagePcbName: string,
  finalStem: string,
  finalPcbName: string,
): Promise<void> {
  if (stagePcbName === finalPcbName && stageStem === finalStem) return;
  const pairs: Array<[string, string]> = [
    [stagePcbName, finalPcbName],
    [`${stageStem}.kicad_pro`, `${finalStem}.kicad_pro`],
    [`${stageStem}.kicad_dru`, `${finalStem}.kicad_dru`],
  ];
  for (const [fromName, toName] of pairs) {
    if (fromName === toName) continue;
    const from = join(stageDir, fromName);
    if (await exists(from)) {
      await rename(from, join(stageDir, toName));
    }
  }
}

async function scoreStageBoard(
  ctx: ToolContext,
  cli: KicadCli,
  boardPath: string,
  outFile: string,
): Promise<ScoreSummary> {
  const report = await runLiveDrc(ctx, cli, {
    board: boardPath,
    outFile,
    parity: false,
    refill: true,
    signal: ctx.signal,
  });
  const openNets = [
    ...new Set(
      report.unconnected
        .flatMap((u) => u.nets)
        .filter((n): n is string => Boolean(n)),
    ),
  ].sort();
  const errorTypes: Record<string, number> = {};
  for (const v of report.violations) {
    if (v.severity !== "error") continue;
    const rule = v.rule || "error";
    errorTypes[rule] = (errorTypes[rule] ?? 0) + 1;
  }
  return {
    [errorKeys]: report.violations.filter(v => v.severity === "error").map(findingKey),
    errors: report.counts.errors,
    warnings: report.counts.warnings,
    unconnected: report.counts.unconnected,
    openNets,
    unconnectedItems: report.unconnected,
    shortIds: conflictIds(report.violations),
    errorTypes,
  };
}

/** Merge seed widths from existing copper + explicit perNet/pair/widthMm overrides. */
function buildPerNetWidths(
  boardText: string,
  opts: {
    minimums?: Record<string, number> | undefined;
    widthMm?: number | undefined;
    nets?: string[] | undefined;
    perNet?: Array<z.infer<typeof PerNetRule>> | undefined;
    pairs?: Array<z.infer<typeof PairRule>> | undefined;
  },
): Array<{ net: string; widthMm?: number; viaDiameterMm?: number; viaDrillMm?: number }> {
  const byNet = new Map<string, { net: string; widthMm?: number; viaDiameterMm?: number; viaDrillMm?: number }>();

  // Preserve existing seed widths for every net currently routed on the board.
  // Normalize pre-KiCad-10 numeric copper net refs (`(net 1)`) to their declared net names first,
  // and skip any net name that is not declared in the board's `(net N "name")` table.
  try {
    const normalizedText = layout.nameCopperNets(boardText).text;
    const declaredNets = new Set<string>();
    for (const netNode of kids(parseSexpr(normalizedText), "net")) {
      const name = typeof netNode[2] === "string" ? netNode[2] : "";
      if (name) declaredNets.add(name);
    }
    const parsed = parseBoard(normalizedText);
    const seedLengths = new Map<string, Map<number, number>>();
    for (const seg of parsed.segments) {
      if (!seg.net || !(seg.w > 0)) continue;
      if (declaredNets.size > 0 && !declaredNets.has(seg.net)) continue;
      const len = Math.hypot(seg.b[0] - seg.a[0], seg.b[1] - seg.a[1]);
      const rounded = Number(seg.w.toFixed(4));
      let bucket = seedLengths.get(seg.net);
      if (!bucket) {
        bucket = new Map();
        seedLengths.set(seg.net, bucket);
      }
      bucket.set(rounded, (bucket.get(rounded) ?? 0) + Math.max(len, 0.01));
    }
    for (const [net, widths] of seedLengths) {
      let bestW = 0;
      let bestLen = -1;
      for (const [w, len] of widths) {
        if (len > bestLen) {
          bestW = w;
          bestLen = len;
        }
      }
      if (bestW > 0) byNet.set(net, { net, widthMm: bestW });
    }
  } catch {
    /* ignore unparseable mock/stub boards */
  }

  // A saved minimum is a floor, never permission to narrow wider seed copper.
  for (const [net, width] of Object.entries(opts.minimums ?? {})) {
    if (opts.nets?.length && !opts.nets.includes(net)) continue;
    byNet.set(net, {net, widthMm: Math.max(width, byNet.get(net)?.widthMm ?? 0)});
  }

  // Apply explicit global widthMm to explicitly requested nets.
  if (opts.widthMm !== undefined && opts.nets?.length) {
    for (const net of opts.nets) {
      const prev = byNet.get(net);
      byNet.set(net, { ...prev, net, widthMm: opts.widthMm });
    }
  }

  // Apply explicit pair widths.
  for (const pair of opts.pairs ?? []) {
    if (pair.widthMm !== undefined) {
      for (const net of [pair.p, pair.n]) {
        const prev = byNet.get(net);
        byNet.set(net, { ...prev, net, widthMm: pair.widthMm });
      }
    }
  }

  // Explicit per-net overrides win over everything (including via-only rules on unrouted nets).
  for (const entry of opts.perNet ?? []) {
    const prev = byNet.get(entry.net);
    const widthMm = entry.widthMm ?? prev?.widthMm;
    const viaDiameterMm = entry.viaDiameterMm ?? prev?.viaDiameterMm;
    const viaDrillMm = entry.viaDrillMm ?? prev?.viaDrillMm;
    if (widthMm !== undefined || viaDiameterMm !== undefined || viaDrillMm !== undefined) {
      byNet.set(entry.net, {
        ...prev,
        net: entry.net,
        ...(widthMm !== undefined ? { widthMm } : {}),
        ...(viaDiameterMm !== undefined ? { viaDiameterMm } : {}),
        ...(viaDrillMm !== undefined ? { viaDrillMm } : {}),
      });
    }
  }

  return [...byNet.values()];
}

async function pickAutoRouter(
  ctx: ToolContext,
  opts: { wantKrtFeatures: boolean },
): Promise<ConcreteRouter> {
  if (opts.wantKrtFeatures) {
    const krtSnap = ctx.services.routers?.get("krt");
    if (krtSnap?.ready) return "krt";
  }
  const designStatus = await ctx.services.design.status().catch(() => undefined);
  for (const id of ["freerouting", "fab_router"] as const) {
    if (routerRuntime(id, ctx.services.routers?.get(id), designStatus).ready) return id;
  }
  if (ctx.services.routers?.get("krt")?.ready) return "krt";
  if (ctx.services.routers?.get("tracemaker")?.ready) return "tracemaker";
  return "freerouting";
}

type VariantOutcome = {
  observedStages?: routing.StageDiagnostic[];
  label: string;
  router: ConcreteRouter;
  stageDir: string;
  boardPath: string;
  wallMs: number;
  message: string;
  error?: string;
  before: ScoreSummary;
  after?: ScoreSummary & { newErrors: number; newlyOpenNets: string[] };
  narrowedNets: string[];
  regressions?: string[];
  viaInPad?: release.ViaInPadReport;
};

function solverReport(attempt: VariantOutcome) {
  const engine = attempt.router;
  const measured = attempt.after;
  const error = attempt.error ?? "";
  const timedOut = /timeout|timed out|deadline/i.test(error);
  const unsupported = /unsupported|does not support/i.test(error);
  const stages = attempt.observedStages ?? [];
  const result =
    !measured && !timedOut && !unsupported
      ? null
      : routing.classifySolverOutcome({
          engine,
          stages,
          timedOut,
          completed:
            !!measured &&
            !error &&
            !measured.errors &&
            !attempt.narrowedNets.length &&
            !attempt.regressions?.length,
          unroutedCount: measured?.unconnected ?? attempt.before.unconnected,
          ...(unsupported ? { unsupportedCapability: error } : {}),
        });
  return {
    label: attempt.label,
    engine,
    routerMessage: attempt.message,
    nativeVerification: measured ? { errors: measured.errors, opens: measured.unconnected } : null,
    ...(attempt.viaInPad ? { viaInPad: attempt.viaInPad } : {}),
    plannedStages: routing.ENGINE_STAGE_MAP[engine],
    stages,
    result,
    ...(error ? { error } : {}),
  };
}

function escapeScreen(text: string, width?: number, clearance?: number) {
  const snapshot = snapshotFromKicadPcb(text);
  if (snapshot.components.reduce((n, c) => n + (c.pads?.length ?? 0), 0) > 4000)
    return { skipped: "pad count exceeds pairwise screening budget" };
  const analysis = routing.analyzePadEscapeFeasibility(snapshot, {
    ...(width ? { minTraceWidthMm: width } : {}),
    ...(clearance !== undefined ? { minClearanceMm: clearance } : {}),
  });
  return {
    advisory: true,
    checkedPads: analysis.checkedPads,
    possibleTraps: analysis.trappedPads.length,
    examples: analysis.trappedPads.slice(0, 20),
  };
}

export function isVariantBetter(v: VariantOutcome, before: ScoreSummary): boolean {
  if (v.error || !v.after || v.regressions?.length) return false;
  if (v.after.newErrors || v.after.newlyOpenNets.length) return false;
  if (v.narrowedNets.length > 0) return false;
  if (v.after.errors > before.errors) return false;
  if (v.after.unconnected > before.unconnected) return false;
  return (
    v.after.unconnected < before.unconnected ||
    v.after.errors < before.errors ||
    (v.after.unconnected === before.unconnected &&
      v.after.errors === before.errors &&
      v.after.warnings < before.warnings)
  );
}

function rankVariants(candidates: VariantOutcome[]): VariantOutcome | null {
  const valid = candidates.filter((c) => !c.error && c.after);
  if (!valid.length) return null;
  return [...valid].sort((a, b) => {
    const ae = a.after!.errors - b.after!.errors;
    if (ae !== 0) return ae;
    const au = a.after!.unconnected - b.after!.unconnected;
    if (au !== 0) return au;
    const an = a.narrowedNets.length - b.narrowedNets.length;
    if (an !== 0) return an;
    const warnings = a.after!.warnings - b.after!.warnings;
    return warnings || a.wallMs - b.wallMs;
  })[0]!;
}

function dedupeCoLocatedVias(boardText: string): { text: string; removed: number } {
  const named = layout.nameCopperNets(boardText).text;
  const spans = layout.copperItems(boardText);
  const namedSpans = layout.copperItems(named);
  if (spans.length !== namedSpans.length) return { text: boardText, removed: 0 };

  const seen = new Set<string>();
  const toRemove: Array<[number, number]> = [];
  for (let i = 0; i < spans.length; i++) {
    const item = spans[i]!;
    if (item.kind !== "via") continue;
    const raw = named.slice(...namedSpans[i]!.span);
    const at = /\(at\s+(-?[\d.]+)\s+(-?[\d.]+)\)/.exec(raw);
    if (!at) continue;
    const size = /\(size\s+([\d.]+)\)/.exec(raw)?.[1] ?? "";
    const drill = /\(drill\s+([\d.]+)\)/.exec(raw)?.[1] ?? "";
    const layers = /\(layers\s+([^)]+)\)/.exec(raw)?.[1]?.trim() ?? "";
    const net = /\(net\s+([^)]+)\)/.exec(raw)?.[1]?.trim() ?? "";
    const key = `${Number(at[1]).toFixed(4)},${Number(at[2]).toFixed(4)}|${size}|${drill}|${layers}|${net}`;
    if (seen.has(key)) {
      toRemove.push(item.span);
    } else {
      seen.add(key);
    }
  }
  if (!toRemove.length) return { text: boardText, removed: 0 };
  let out = "";
  let cursor = 0;
  for (const [start, end] of toRemove) {
    let trimStart = start;
    while (trimStart > cursor && /[ \t\r\n]/.test(boardText[trimStart - 1]!)) trimStart--;
    out += boardText.slice(cursor, trimStart);
    cursor = end;
  }
  out += boardText.slice(cursor);
  return { text: out, removed: toRemove.length };
}

async function runSingleVariant(
  ctx: ToolContext,
  cli: KicadCli,
  params: {
    relocate: boolean;
    projectDir: string;
    seed?: string;
    sourceDir: string;
    stem: string;
    pcbName: string;
    stageDir: string;
    originFiles: Record<string, string>;
    label: string;
    router: ConcreteRouter;
    before: ScoreSummary;
    nets?: string[] | undefined;
    unrouteFirst: boolean;
    locksApproved?: string | undefined;
    repair?: ReturnType<typeof conflictingCopper> | undefined;
    ripNets?: string[] | undefined;
    ripBlockersRadiusMm?: number | undefined;
    widthMm?: number | undefined;
    clearanceMm?: number | undefined;
    viaDiameterMm?: number | undefined;
    viaDrillMm?: number | undefined;
    perNet: Array<{ net: string; widthMm?: number; viaDiameterMm?: number; viaDrillMm?: number }>;
    explicitPerNet?: Array<z.infer<typeof PerNetRule>> | undefined;
    pairs?: Array<z.infer<typeof PairRule>> | undefined;
    layers?: string[] | undefined;
    freeroutingPasses: number;
    timeoutMs: number;
    krtGridMm?: number | undefined;
    krtViaCost?: number | undefined;
  },
): Promise<VariantOutcome> {
  return withNewRouteStage(params.stageDir, () => routeInStage(ctx, cli, params));
}

async function routeInStage(
  ctx: ToolContext,
  cli: KicadCli,
  params: Parameters<typeof runSingleVariant>[2],
): Promise<VariantOutcome> {
  const started = Date.now();
  const observedStages: routing.StageDiagnostic[] = [];
  let activeStage: routing.RoutingStageName | undefined;
  let stageStart = started;
  const record = (
    stage: routing.RoutingStageName,
    status: routing.StageDiagnostic["status"],
    detail?: string,
  ) =>
    observedStages.push({
      engine: params.router,
      stage,
      status,
      durationMs: Date.now() - stageStart,
      ...(detail ? { detail } : {}),
    });
  const toClear = [...new Set([...(params.unrouteFirst ? (params.nets ?? []) : []), ...(params.ripNets ?? [])])];
  const usesCanonicalStageName =
    params.router === "freerouting" ||
    params.router === "fab_router" ||
    params.router === "tracemaker" ||
    toClear.length > 0;
  const stagePcbName = usesCanonicalStageName ? PROJECT_FILES.boardPcb : params.pcbName;
  const stageStem = usesCanonicalStageName ? "board" : params.stem;
  const activeBoardPath = join(params.stageDir, stagePcbName);
  const activeProPath = join(params.stageDir, `${stageStem}.kicad_pro`);
  const finalBoardPath = join(params.stageDir, params.pcbName);

  await stageBoardDir(
    params.sourceDir,
    params.stem,
    params.pcbName,
    params.stageDir,
    stageStem,
    stagePcbName,
  );
  if (params.seed !== undefined) await writeFile(activeBoardPath, params.seed);
  // Persist the pre-routing origin snapshot captured before staging/routing any variant.
  await writeJson(join(params.stageDir, "origin.json"), {
    project: params.projectDir,
    sourcePcb: relative(params.projectDir, join(params.sourceDir, params.pcbName)),
    files: params.originFiles,
  });
  const savedProBytes = (await exists(activeProPath)) ? await readFile(activeProPath) : null;
  const beforeCopper = await readCopperFile(activeBoardPath).catch(() => null);

  const restorePro = async () => {
    if (savedProBytes) await writeFile(activeProPath, savedProBytes);
  };

  let bridgeOpen = false;
  const releaseStageBridge = async () => {
    if (!bridgeOpen) return;
    bridgeOpen = false;
    await ctx.services.design.release(params.stageDir).catch(() => undefined);
  };

  try {
    let untouchedBoardText = await readFile(activeBoardPath, "utf8");
    if (params.repair) {
      if (untouchedBoardText !== params.repair.original)
        throw new Error("Board changed after conflict measurement. Retry routing.");
      untouchedBoardText = params.repair.text;
      await writeFile(activeBoardPath, untouchedBoardText, "utf8");
    }
    // Optional targeted copper clearing on the isolated stage copy only.
    const rippedBlockerNets: string[] = [];
    if (params.ripBlockersRadiusMm !== undefined && params.before.unconnectedItems.length > 0) {
      const reqForRip = await readOperationInputs(params.stageDir, stagePcbName);
      const curText = await readFile(activeBoardPath, "utf8");
      const ripped = L.ripBoard(
        curText,
        { window: [], aroundOpens: params.ripBlockersRadiusMm },
        {
          drc: {
            violations: [],
            unconnected: params.before.unconnectedItems,
          },
          acceptance: { results: {} },
        },
        L.ripContext(reqForRip),
        params.stageDir,
      );
      if (ripped.record.removed > 0) {
        await writeFile(activeBoardPath, ripped.text, "utf8");
        rippedBlockerNets.push(...ripped.record.nets);
      }
    }
    if (toClear.length) {
      bridgeOpen = true;
      await ctx.services.design.unroute(params.stageDir, toClear, params.locksApproved);
      await restorePro();
    }

    const pairNets = (params.pairs ?? []).flatMap((pair) => [pair.p, pair.n]);
    const effectiveNets =
      params.nets?.length || params.ripNets?.length || rippedBlockerNets.length
        ? [...new Set([...(params.nets ?? []), ...pairNets, ...(params.ripNets ?? []), ...rippedBlockerNets])]
        : undefined;

    let message = "";
    stageStart = Date.now();
    activeStage = "global_and_detail_route";
    if (params.router === "freerouting" || params.router === "fab_router") {
      bridgeOpen = true;
      const targetNets = effectiveNets;
      const settings: Record<string, unknown> = {
        ...(params.perNet.length ? { perNet: params.perNet } : {}),
        ...(params.pairs?.length ? { differentialPairs: params.pairs } : {}),
        ...(params.widthMm !== undefined ? { trackWidthMm: params.widthMm } : {}),
        ...(params.clearanceMm !== undefined ? { clearanceMm: params.clearanceMm } : {}),
        ...(params.viaDiameterMm !== undefined ? { viaDiameterMm: params.viaDiameterMm } : {}),
        ...(params.viaDrillMm !== undefined ? { viaDrillMm: params.viaDrillMm } : {}),
        ...(params.layers?.length ? { layers: params.layers } : {}),
      };
      const summary = await ctx.services.design.route(
        params.stageDir,
        {
          router: params.router,
          ...(params.router === "freerouting" ? { freerouting: { passes: params.freeroutingPasses } } : {}),
          ...(targetNets ? { nets: targetNets } : {}),
          maxTimeMs: params.timeoutMs,
          refillZones: true,
          ...(Object.keys(settings).length ? { settings } : {}),
        },
        {
          signal: ctx.signal,
          onProgress: (prog) => {
            const detail = [
              prog.phase,
              prog.pass !== undefined ? `pass ${prog.pass}` : null,
              prog.routed !== undefined && prog.total !== undefined ? `${prog.routed}/${prog.total} routed` : null,
              prog.violations !== undefined ? `${prog.violations} violations` : null,
              prog.message,
            ]
              .filter(Boolean)
              .join(", ");
            ctx.progress(
              prog.percent !== undefined ? Math.max(0.05, Math.min(0.95, prog.percent / 100)) : 0.5,
              `${params.label} (${params.router}): ${detail || prog.state}`,
            );
          },
        },
      );
      // Preserve non-target copper/vias/footprints byte-for-byte on scoped routes and strip
      // exact co-located duplicate vias emitted by fab_router when re-saving existing vias.
      const routedBoardText = await readFile(activeBoardPath, "utf8");
      if (routedBoardText !== untouchedBoardText) {
        const scopedText = targetNets?.length
          ? layout.replaceCopper(untouchedBoardText, routedBoardText, new Set(targetNets)).text
          : routedBoardText;
        const cleaned = dedupeCoLocatedVias(scopedText).text;
        if (cleaned !== routedBoardText) {
          await writeFile(activeBoardPath, cleaned, "utf8");
        }
      }
      message = summary.message || `${params.router}: ${summary.routed}/${summary.total} routed`;
    } else if (params.router === "tracemaker") {
      const host = layoutHost(ctx, cli.path);
      const tm = await layout.engineReady(host, "tracemaker");
      if (!tm.path) {
        throw new Error(tm.why ?? "TraceMaker is not installed or unavailable offline.");
      }
      const traceMakerPerNet = params.perNet.filter(
        (entry): entry is typeof entry & { widthMm: number } => entry.widthMm !== undefined,
      );
      const summary = await runTraceMaker({
        binary: tm.path,
        snapshotDir: params.stageDir,
        timeoutMs: params.timeoutMs,
        signal: ctx.signal,
        ...(traceMakerPerNet.length ? { perNet: traceMakerPerNet.map(({ net, widthMm }) => ({ net, widthMm })) } : {}),
        onProgress: (prog) => ctx.progress(0.5, `${params.label} (tracemaker): ${prog.message ?? prog.state}`),
      });
      // TraceMaker routes the whole board; preserve non-target nets byte-for-byte when scoped.
      const routedBoardText = await readFile(activeBoardPath, "utf8");
      if (routedBoardText !== untouchedBoardText) {
        const scopedText = effectiveNets?.length
          ? layout.replaceCopper(untouchedBoardText, routedBoardText, new Set(effectiveNets)).text
          : routedBoardText;
        const cleaned = dedupeCoLocatedVias(scopedText).text;
        if (cleaned !== routedBoardText) {
          await writeFile(activeBoardPath, cleaned, "utf8");
        }
      }
      message = summary.message;
    } else {
      // KRT direct routing engine
      const host = layoutHost(ctx, cli.path);
      const krtReady = await layout.engineReady(host, "krt");
      if (!krtReady.path) {
        throw new Error(krtReady.why ?? "KiCadRoutingTools (krt) is not installed or unavailable offline.");
      }
      const req = await readOperationInputs(params.stageDir, stagePcbName, {
        ...(params.nets?.length ? { nets: params.nets } : {}),
        ...(params.widthMm !== undefined ? { width: params.widthMm } : {}),
        ...(params.layers?.length ? { layers: params.layers } : {}),
      });
      const krtWork = join(params.stageDir, ".krt-work");
      const krtArgs: string[] = [];
      if (params.krtGridMm !== undefined) krtArgs.push("--grid-step", String(params.krtGridMm));
      if (params.krtViaCost !== undefined) krtArgs.push("--via-cost", String(params.krtViaCost));
      const pairStages: layout.KrtPlan["stages"] = (params.pairs ?? []).map((pair, idx) => ({
        name: `pair-${idx}`,
        tool: "route_diff",
        args: [
          "--nets",
          pair.p,
          pair.n,
          ...(params.layers?.length ? ["--layers", ...params.layers] : []),
          ...(pair.widthMm !== undefined ? ["--track-width", String(pair.widthMm)] : []),
          ...(pair.skewToleranceMm !== undefined ? layout.intraMatchArgs([], pair.skewToleranceMm) : []),
          ...(pair.gapMm !== undefined ? ["--diff-pair-gap", String(pair.gapMm)] : []),
          ...krtArgs,
        ],
      }));
      const pairNetSet = new Set((params.pairs ?? []).flatMap((p) => [p.p, p.n]));
      const singleNets = effectiveNets?.filter((n) => !pairNetSet.has(n));
      const plan: layout.KrtPlan = {
        stages: [
          ...pairStages,
          ...(singleNets === undefined || singleNets.length > 0 || pairStages.length === 0
            ? [
                {
                  name: "route",
                  tool: "route",
                  args: [
                    ...(singleNets?.length ? ["--nets", ...singleNets] : []),
                    ...(params.layers?.length ? ["--layers", ...params.layers] : []),
                    ...(params.widthMm !== undefined ? ["--track-width", String(params.widthMm)] : []),
                    ...krtArgs,
                  ],
                },
              ]
            : []),
        ],
      };
      const record = await layout.routeKrt(host, {
        placed: params.stageDir,
        pcbName: stagePcbName,
        out: krtWork,
        plan,
        stem: stageStem,
        req,
        score: false,
        ...(effectiveNets?.length ? { selectedNets: effectiveNets } : {}),
      });
      if (record.error) throw new Error(`KRT: ${record.error}`);
      const routedFile = join(krtWork, "routed-native-names.kicad_pcb");
      if (await exists(routedFile)) {
        const native = await readFile(activeBoardPath, "utf8");
        const routed = layout.nameCopperNets(await readFile(routedFile, "utf8")).text;
        const merged = effectiveNets?.length
          ? layout.replaceCopper(native, routed, new Set(effectiveNets))
          : layout.replaceCopper(native, routed);
        await writeFile(activeBoardPath, merged.text, "utf8");
      }
      message = `KRT completed (${record.stages.length} stage(s))`;
    }

    record("global_and_detail_route","executed");
    activeStage = undefined;
    await restorePro();
    await releaseStageBridge();
    if (params.repair) {
      const merged = mergeConflictRepair(untouchedBoardText, await readFile(activeBoardPath, "utf8"), effectiveNets ?? []);
      const repaired = dedupeCoLocatedVias(merged).text;
      await writeFile(activeBoardPath, repaired, "utf8");
    }
    await finalizeStageNames(params.stageDir, stageStem, stagePcbName, params.stem, params.pcbName);

    activeStage = "independent_drc_verify";
    stageStart = Date.now();
    const reportPath = join(params.stageDir, "drc-after.json");
    let score = await scoreStageBoard(ctx, cli, finalBoardPath, reportPath);
    if (params.relocate && !params.pairs?.length && !score.errors && !score.unconnected) {
      const original = await readFile(finalBoardPath, "utf8");
      const trialReport = join(params.stageDir, "drc-relocate.json");
      let trials = 0;
      for (const trial of viaEscapes(untouchedBoardText, original)) {
        if (++trials > 4) break;
        let accepted = false;
        try {
          await writeFile(finalBoardPath, trial);
          const checked = await scoreStageBoard(ctx, cli, finalBoardPath, trialReport);
          ctx.signal.throwIfAborted();
          if (checked.errors || checked.unconnected || checked.warnings > score.warnings) continue;
          await rename(trialReport, reportPath);
          accepted = true;
          score = checked;
          message += " Relocated a via out of a pad and verified with KiCad DRC.";
          break;
        } finally {
          if (!accepted) await writeFile(finalBoardPath, original);
        }
      }
    }
    record("independent_drc_verify","executed","KiCad project severity with zone refill");
    activeStage = undefined;
    const priorOpens = new Set(params.before.openNets);
    const after = {
      ...score,
      newErrors: addedFindingIndices(params.before[errorKeys], score[errorKeys]).length,
      newlyOpenNets: score.openNets.filter(net => !priorOpens.has(net)),
    };
    const afterCopper = await readCopperFile(finalBoardPath).catch(() => null);

    // Measure any unintended narrowed nets honestly against beforeCopper.
    const explicitWidthByNet = new Map<string, number>();
    if (params.widthMm !== undefined && params.nets?.length) {
      for (const net of params.nets) explicitWidthByNet.set(net, params.widthMm);
    }
    for (const pair of params.pairs ?? []) {
      if (pair.widthMm !== undefined) {
        explicitWidthByNet.set(pair.p, pair.widthMm);
        explicitWidthByNet.set(pair.n, pair.widthMm);
      }
    }
    for (const entry of params.explicitPerNet ?? []) {
      if (entry.widthMm !== undefined) explicitWidthByNet.set(entry.net, entry.widthMm);
    }

    const narrowedNets: string[] = [];
    if (beforeCopper && afterCopper) {
      const beforeFact = quality(beforeCopper, beforeCopper.nets, []);
      const afterFact = quality(afterCopper, afterCopper.nets, []);
      const afterByNet = new Map(afterFact.nets.map((n) => [n.net, n]));
      for (const prev of beforeFact.nets) {
        const next = afterByNet.get(prev.net);
        const requested = explicitWidthByNet.get(prev.net);
        const minAllowed =
          prev.minWidthMm === null
            ? null
            : requested !== undefined
              ? Math.min(prev.minWidthMm, requested)
              : prev.minWidthMm;
        if (minAllowed !== null && next?.minWidthMm !== null && next && next.minWidthMm + 1e-4 < minAllowed) {
          narrowedNets.push(`${prev.net} (${prev.minWidthMm}->${next.minWidthMm} mm)`);
        }
      }
    }

    return {
      label: params.label,
      router: params.router,
      stageDir: params.stageDir,
      boardPath: finalBoardPath,
      observedStages,
      wallMs: Date.now() - started,
      message,
      before: params.before,
      after,
      narrowedNets,
    };
  } catch (error) {
    if (activeStage) record(activeStage,"failed");
    await restorePro().catch(() => undefined);
    if (ctx.signal.aborted || (error instanceof ToolError && error.code === "cancelled")) {
      throw error instanceof ToolError ? error : new ToolError("route cancelled", "cancelled");
    }
    return {
      label: params.label,
      router: params.router,
      stageDir: params.stageDir,
      boardPath: finalBoardPath,
      observedStages,
      wallMs: Date.now() - started,
      message: "",
      error: error instanceof Error ? error.message : String(error),
      before: params.before,
      narrowedNets: [],
    };
  } finally {
    await releaseStageBridge();
  }
}

const routeTool = defineTool({
  name: "board_route",
  boardScoped: true,
  toolset: "core",
  title: "Route, unroute, adopt, or diagnose PCB nets and pad-to-pad skew",
  description:
    "action=repair stages up to three scoped passes on shorts, opens and saved intent violations, stopping on regression or no progress. Direct PCB routing across freerouting, fab_router, krt, and tracemaker. Automatically preserves existing seed trace widths and .kicad_pro rules, scores every attempt with refilled-zone project-severity KiCad DRC, and supports up to 4 side-by-side variants. action='route' routes on an isolated copy and adopts per adopt policy; 'adopt' applies a retained candidatePath; 'unroute' clears named nets (or all with confirmAll=true); 'diagnose' reports open-net walls, crossings, and diff-pair paths vs total lengths. Use 'measure' with pathPairs for read-only pin paths without DRC.",
  inputSchema: {
    action: z.enum(["route", "repair", "adopt", "unroute", "diagnose", "measure"]).default("route"),
    router: RouterChoice.default("auto"),
    nets: z.array(z.string().min(1)).max(500).optional(),
    unrouteFirst: z.boolean().default(false).describe("Clear existing copper on `nets` before routing."),
    ripConflicting: z.boolean().default(false).describe("Rip only shorted copper UUIDs and route affected nets, falling back to scoped opens. Exclusive of other rip modes."),
    ripNets: z.array(z.string().min(1)).max(200).optional().describe("Additional nets whose copper may be ripped and rerouted."),
    ripBlockersRadiusMm: z.number().positive().max(20).optional().describe("When KRT is available, rip blocking copper within this radius of open pads."),
    widthMm: z.number().positive().optional(),
    clearanceMm: z.number().nonnegative().optional(),
    viaDiameterMm: z.number().positive().optional(),
    viaDrillMm: z.number().positive().optional(),
    perNet: z.array(PerNetRule).max(200).optional(),
    pairs: z.array(PairRule).max(100).optional(),
    pathPairs: pathPairs.optional().describe(
      "Measure or diagnose two nets between [from,to] REF.PAD endpoints. viaMm adds mm per via traversal (default 0).",
    ),
    layers: z.array(z.string().min(1)).min(1).max(160).optional(),
    freeroutingPasses: z.number().int().min(1).max(1000).default(100),
    verbose: z.boolean().optional().describe("Include all baseline DRC items inline instead of a report path."),
    timeoutSeconds: z.number().int().min(1).default(300).describe("Router time budget in seconds (clamped to 5..1800)."),
    variants: z.array(RouteVariant).min(1).max(4).optional().describe("Compare DRC and route quality for up to 4 variants."),
    adopt: z
      .enum(["if_better", "always", "never"])
      .default("if_better")
      .describe("if_better: require improvement without new DRC errors, newly open nets, increased opens or unintended narrowing; always: adopt winning candidate; never: keep candidates on disk for inspection."),
    candidatePath: z.string().min(1).optional().describe("Project-relative candidate .kicad_pcb to adopt."),
    confirmAll: z.boolean().default(false).describe("Required for unroute without nets."),
    replaceNewer: z.boolean().default(false).describe("Allow adoption over newer edits to the source PCB."),
    locksApproved: z.string().trim().min(1).optional().describe(locksApprovalDescription),
    reason: z.string().max(300).optional(),
    pcb: z.string().min(1).optional(),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: false,
  },
  longRunning: true,
  handler: (args, outerCtx) =>
    runDurable(outerCtx, "board_route", async (ctx) => {
      const project = ctx.requireProject();
      const files = await locateProject(project.dir, args.pcb);
      const boardDir = dirname(files.pcb);
      const pcbRel = relative(project.dir, files.pcb);
      const pcbName = basename(files.pcb);

      if (args.action === "repair" && (args.adopt === "always" || args.variants || args.unrouteFirst || args.ripNets || args.ripBlockersRadiusMm || args.replaceNewer))
        throw new ToolError("Repair controls its own rip modes and requires guarded adoption or never.", "invalid_args");
      if (args.pathPairs && args.action !== "diagnose" && args.action !== "measure")
        throw new ToolError("pathPairs requires action=measure or diagnose.", "invalid_args");
      if (args.pathPairs?.some(pair => pair.p === pair.n))
        throw new ToolError("pathPairs requires two different nets per comparison.", "invalid_args");
      if (args.ripConflicting && (args.action !== "route" || args.unrouteFirst || args.ripNets?.length || args.ripBlockersRadiusMm))
        throw new ToolError("ripConflicting requires action=route and cannot be combined with explicit rip modes.", "invalid_args");
      if (args.action === "unroute") {
        if (!args.nets?.length && !args.confirmAll) {
          throw new ToolError(
            "Unrouting all nets requires confirmAll=true, or specify nets: ['NET1', ...].",
            "precondition",
          );
        }
        if (pcbName !== PROJECT_FILES.boardPcb) {
          throw new ToolError(
            `action='unroute' requires a board named ${PROJECT_FILES.boardPcb} (got ${pcbRel}); the design bridge targets ${PROJECT_FILES.boardPcb} within the selected board directory.`,
            "precondition",
          );
        }
        const before = await readCopperFile(files.pcb).catch(() => null);
        let removed: Awaited<ReturnType<typeof ctx.services.design.unroute>>;
        try {
          removed = await ctx.services.design.unroute(boardDir, args.nets, args.locksApproved);
        } finally {
          if (boardDir !== project.dir) {
            await ctx.services.design.release(boardDir).catch(() => undefined);
          }
        }
        const after = before ? await readCopperFile(files.pcb).catch(() => null) : null;
        const removedFacts = before && after ? await recordRemoval(boardDir, before, after) : null;
        const lines = [
          `Unrouted ${args.nets?.length ? args.nets.join(", ") : "ALL nets"} (${pcbRel}): removed ${removed.tracks} track(s) and ${removed.vias} via(s).`,
          ...(removedFacts
            ? [copperChangeText(removedFacts)]
            : []),
        ];
        return ok(lines.join("\n"), {
          pcb: pcbRel,
          removed,
          nets: args.nets ?? "all",
          ...(removedFacts ? { removedCopperFacts: removedFacts } : {}),
        });
      }

      if (args.action === "adopt") {
        if (!args.candidatePath) {
          throw new ToolError("action='adopt' requires candidatePath.", "invalid_args");
        }
        const candidateAbs = await jailPath(project.dir, args.candidatePath);
        if (!(await exists(candidateAbs))) {
          throw new ToolError(`Candidate board not found: ${args.candidatePath}`, "not_found");
        }
        const adopted = await adoptCandidate(ctx, {
          routeCandidate: true,
          candidate: candidateAbs,
          board: pcbRel,
          reason: args.reason ?? `route adopt ${args.candidatePath}`,
          ...(args.replaceNewer ? { replaceNewer: true } : {}),
          replaceNewerArg: "replaceNewer",
          ...(args.locksApproved ? { locks_approved: args.locksApproved } : {}),
        });
        return ok(adopted.text, { adopted: true, candidatePath: args.candidatePath, adoption: adopted.data });
      }

      const readPaths = async () => pathInputs(await readFile(files.pcb, "utf8"), args.pathPairs);
      if (args.action === "measure") {
        if (!args.pathPairs) throw new ToolError("measure requires pathPairs.", "invalid_args");
        const { parsed, arcs, explicit } = await readPaths();
        const pairPaths = L.measurePairPaths(parsed, explicit, parsed.copperLayers, arcs);
        return ok(L.pairPathLines(pairPaths).join("\n"), { pairPaths });
      }

      const cli = await requireKicad(ctx);

      if (args.action === "diagnose") {
        const work = await jailPath(project.dir, `.fabdesk/v2-routes/diag-${randomUUID().slice(0, 8)}`);
        await mkdir(work, { recursive: true });
        const drc = await scoreStageBoard(ctx, cli, files.pcb, join(work, "drc.json"));
        const { parsed, arcs, explicit } = await readPaths();
        const req = await readOperationInputs(project.dir, args.pcb);
        const targetNets = args.nets?.length ? args.nets : drc.openNets;

        const host = layoutHost(ctx, cli.path);
        const walls =
          targetNets.length > 0
            ? (await L.krtForensics(host, files.pcb, targetNets).catch(() => null)) ??
              L.whyLines(
                L.whyOpen(
                  parsed,
                  L.opensOf(drc.unconnectedItems),
                  targetNets,
                ),
              )
            : ["No open nets detected by KiCad DRC."];

        const crossings = L.findCrossings(parsed, {
          ground: profile(req.acceptance).ground,
          fixed: (ref) => parsed.footprints.get(ref)?.locked === true,
        });
        // Net names are literal (including +, / and brackets). A requested pair
        // can have a measurable path even without a spacing rule in the project.
        const requested = [...(args.pairs ?? []), ...explicit];
        const specs = L.classesAndPairs(req).filter(({ p, n }) =>
          !requested.length || requested.some(row => row.p === p && row.n === n),
        );
        const stack = profile(req.acceptance).copper;
        const pairMeasures = L.measurePairs(parsed, specs, stack, false);
        const pairPaths = L.measurePairPaths(parsed, requested.length ? requested : specs, stack, arcs);

        const lines = [
          `Route diagnostics (${pcbRel}): ${drc.errors} DRC errors, ${drc.unconnected} unconnected (${drc.openNets.length} open net(s)).`,
          ...L.pairPathLines(pairPaths.slice(0, 20)),
          ...(pairPaths.length > 20 ? [`Showing 20 of ${pairPaths.length} paths. See pairPaths for all.`] : []),
          ...walls.slice(0, 40),
          ...(crossings.length ? [`Crossings (${crossings.length}):`, ...L.crossingLines(crossings).slice(0, 20)] : []),
          ...(Object.keys(pairMeasures).length ? ["Diff pairs:", ...L.measureLines(pairMeasures, false).slice(0, 20)] : []),
        ];
        return ok(lines.join("\n"), {
          drc,
          padEscape:escapeScreen(await readFile(files.pcb,"utf8"),args.widthMm,args.clearanceMm),
          walls: walls.slice(0, 40),
          crossings: crossings.slice(0, 30),
          pairs: pairMeasures,
          pairPaths,
        });
      }

      // A lock observed at the start makes this invocation candidate-only, even if
      // KiCad closes before routing finishes. Adoption needs a separate, fresh call.
      const initialLocks = await inspectExternalKicadLocks(project.dir, { pcb: pcbRel });
      const adoptRoute = async (input: Parameters<typeof adoptCandidate>[1]) => {
        const candidatePath = relative(project.dir, input.candidate);
        try {
          if (initialLocks.length)
            throw new ToolError(`KiCad lock detected when routing began (${initialLocks.map(l => l.path).join(", ")}).`,
              "precondition", { code: "kicad_lock_active", locks: initialLocks });
          return await adoptCandidate(ctx, input);
        } catch (error) {
          if (!(error instanceof ToolError) || error.code !== "precondition") throw error;
          throw new ToolError(`${error.message} Candidate retained at ${candidatePath}. Inspect the saved revision before explicit adoption.`,
            "precondition", { ...error.data, candidatePath, adopted: false });
        }
      };

      // action === "route"
      const runId = `r-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
      const runDir = await jailPath(project.dir, `.fabdesk/v2-routes/${runId}`);
      await mkdir(runDir, { recursive: true });

      const usesTraceMaker =
        args.router === "tracemaker" || Boolean(args.variants?.some((v) => v.router === "tracemaker"));
      const footprint = usesTraceMaker ? await routerFootprintFor([files.pcb]) : null;
      const job = await governor().admit({
        cls: usesTraceMaker ? "tracemaker" : "router",
        label: `board_route ${args.router}`,
        paths: [files.pcb],
        signal: ctx.signal,
        memGiB: footprint ? footprint.memGiB : await boardMemGiB([files.pcb]),
        ...(footprint ? { hardGiB: footprint.gridGiB } : {}),
        onWait: (w) => ctx.progress(0, w),
      });

      let jobReleased = false;
      const releaseJob = () => {
        if (jobReleased) return;
        jobReleased = true;
        job.release();
      };

      try {
        ctx.progress(0.05, "measuring baseline DRC before routing");
        // Capture one consistent pre-routing origin snapshot before staging or routing any variant.
        const originFiles = await designFileHashes(project.dir, { pcb: pcbRel });
        const boardText = await readFile(files.pcb, "utf8");
        const padEscape = escapeScreen(boardText,args.widthMm,args.clearanceMm);
        const before = await scoreStageBoard(ctx, cli, files.pcb, join(runDir, "drc-before.json"));
        const preview = args.verbose ? before : inlineScore(before);
        const scoreFile = join(runDir, "score-before.json");
        const scoreReport =
          preview === before || args.action === "repair"
            ? undefined
            : relative(project.dir, scoreFile);
        if (scoreReport) await writeJson(scoreFile, before);
        const baseline = { before: preview, ...(scoreReport ? { scoreReport } : {}) };
        const intent = await loadIntent(project.dir, files.pcb);
        const relocate = intent?.data.viaInPad?.relocate === true && !intent.data.viaInPad.allow && !intent.data.pairs?.length;
        const checkVias = (attempt: VariantOutcome, source: string, routed: string, regressions: string[]) => {
          const report = release.viaInPadReport(source, routed, release.viaInPadPolicy(intent?.data.viaInPad));
          attempt.viaInPad = report;
          if (!report.allowed && report.vias.length) regressions.push(report.text);
          attempt.regressions = regressions;
        };
        if (args.action === "repair") {
          const reservations = new routing.ReversibleReservationSet();
          const released:string[] = [];
          const diagnostics:ReturnType<typeof solverReport>[] = [];
          let convergence;
          const skippedLocked = new Map<string, ReturnType<typeof conflictingCopper>["skippedLocked"][number]>();
          const history = [];
          let best = before;
          let seed = boardText;
          let review = repairMetrics(seed, intent?.data);
          let winner: VariantOutcome | undefined;
          let stop = "pass limit";
          const deadline = Date.now() + Math.min(1800, Math.max(5, args.timeoutSeconds)) * 1000;
          const inScope = (net: string) => !args.nets?.length || args.nets.includes(net);
          for (let pass = 1; pass <= 3; pass++) {
            ctx.signal.throwIfAborted();
            const repair = conflictingCopper(
              seed,
              best.shortIds ?? [],
              args.nets,
              args.locksApproved,
            );
            for (const item of repair.skippedLocked) skippedLocked.set(item.id, item);
            for (const item of repair.skippedLocked) reservations.add(item.net,"user_locked");
            const opens = best.openNets.filter(inScope);
            const violation = review.checks.find(
              (c) => c.status === "outside" && c.nets.every(inScope),
            );
            const reroute = !repair.nets.length && !opens.length;
            let targets = repair.nets.length
              ? repair.nets
              : opens.length
                ? opens
                : (violation?.nets ?? []);
            const held = new Set(reservations.activeNets());
            const unreserved = targets.filter((net) => !held.has(net));
            if (unreserved.length) targets = unreserved;
            else if (targets.length) {
              released.push(...reservations.releaseSolverReservations());
              targets = targets.filter((net) => !reservations.activeNets().includes(net));
            }
            if (!targets.length) {
              stop = repair.skippedLocked.length ? "locked shorted copper" : "no eligible routing targets";
              break;
            }
            const pairs = routingPairs(args.pairs, intent?.data.pairs, targets)
              .filter(p => targets.includes(p.p) && targets.includes(p.n));
            const router = args.router === "auto"
              ? await pickAutoRouter(ctx, { wantKrtFeatures: pairs.length > 0 }) : args.router;
            const perNet = buildPerNetWidths(seed, {
              widthMm: args.widthMm,
              nets: targets,
              perNet: args.perNet,
              pairs,
            });
            for (const [net, width] of Object.entries(intent?.data.minWidthMm ?? {})) {
              if (!targets.includes(net)) continue;
              const rule = perNet.find((r) => r.net === net);
              if (rule) rule.widthMm = Math.max(rule.widthMm ?? 0, width);
              else perNet.push({ net, widthMm: width });
            }
            const timeoutMs = deadline - Date.now();
            if (timeoutMs < 1) {
              stop = "time limit";
              break;
            }
            const geometryHash = createHash("sha256")
              .update(seed)
              .update(JSON.stringify([originFiles, intent?.sha256]))
              .digest("hex");
            const strategyKey = createHash("sha256")
              .update(JSON.stringify([router, targets, perNet, pairs, args]))
              .digest("hex");
            convergence = await priorConvergence(
              project.dir,
              geometryHash,
              strategyKey,
              project.workspaceDir,
            );
            if (convergence.shouldStop) {
              stop = convergence.reason!;
              break;
            }
            const attempt = await runSingleVariant(ctx, cli, {
              relocate,
              projectDir: project.dir,
              sourceDir: boardDir,
              stem: files.stem,
              pcbName,
              stageDir: join(runDir, "repair-" + pass),
              originFiles,
              label: "repair-" + pass,
              router,
              before: best,
              nets: targets,
              repair,
              seed,
              unrouteFirst: reroute,
              locksApproved: args.locksApproved,
              widthMm: args.widthMm,
              clearanceMm: args.clearanceMm,
              viaDiameterMm: args.viaDiameterMm,
              viaDrillMm: args.viaDrillMm,
              perNet,
              explicitPerNet: args.perNet,
              pairs,
              layers: args.layers,
              freeroutingPasses: args.freeroutingPasses,
              timeoutMs,
            });
            const candidatePath = relative(project.dir, attempt.boardPath);
            if (!attempt.after || attempt.error) {
              diagnostics.push(solverReport(attempt));
              history.push({ pass, router, targets, accepted: false, error: attempt.error });
              stop = "router failed";
              break;
            }
            const next = await readFile(attempt.boardPath, "utf8");
            const measured = repairMetrics(next, intent?.data);
            const regressions = regressionsSince(review, measured);
            checkVias(attempt, seed, next, regressions);
            diagnostics.push(solverReport(attempt));
            const after = attempt.after;
            // Keep measurable progress toward this pass's target, even across several passes.
            const targetIndex = violation ? review.checks.indexOf(violation) : -1;
            const actual = measured.checks[targetIndex]?.actual;
            const improvedTarget = reroute && violation?.actual != null && actual != null &&
              (violation.kind === "minWidthMm" ? actual > violation.actual + 1e-6 : actual < violation.actual - 1e-6);
            const safe =
              !after.newErrors &&
              !after.newlyOpenNets.length &&
              !attempt.narrowedNets.length &&
              after.errors <= best.errors &&
              after.unconnected <= best.unconnected &&
              after.warnings <= best.warnings &&
              !regressions.length;
            const accepted =
              safe && next !== seed && (isVariantBetter(attempt, best) || improvedTarget);
            history.push({
              pass,
              router,
              targets,
              accepted,
              candidatePath,
              after,
              regressions,
              narrowed: attempt.narrowedNets,
              checks: measured.checks,
            });
            ctx.signal.throwIfAborted();
            if ((await readFile(files.pcb, "utf8")) !== boardText)
              throw new ToolError("Source changed during repair.", "precondition");
            convergence = await recordConvergenceAttempt({
              projectDir: project.dir,
              ...(project.workspaceDir ? { workspaceDir: project.workspaceDir } : {}),
              geometryHash,
              strategyKey,
              failureSignature: JSON.stringify([
                safe ? "no progress" : "regression",
                after.errors,
                after.openNets,
                regressions,
              ]),
              outcome: accepted ? "progress" : "failed",
            });
            if (!accepted) {
              released.push(...reservations.releaseSolverReservations());
              stop = safe ? "no progress" : "regression";
              break;
            }
            for (const net of targets) if (!after.openNets.includes(net)) reservations.add(net,"solver_reserved","completed repair target");
            best = after;
            seed = next;
            review = measured;
            winner = attempt;
          }
          ctx.signal.throwIfAborted();
          if (
            (await loadIntent(project.dir, files.pcb))?.sha256 !== intent?.sha256 ||
            (await readFile(files.pcb, "utf8")) !== boardText
          )
            throw new ToolError(
              "Board or intent changed during repair. Recheck and retry.",
              "precondition",
            );
          const candidatePath = winner ? relative(project.dir, winner.boardPath) : null;
          const report = join(runDir, "repair.json");
          await writeJson(report, { before, history, stop, candidatePath, intent, diagnostics, convergence, padEscape, reservations:reservations.snapshot(),released, skippedLocked: [...skippedLocked.values()] });
          let adoption;
          if (winner && args.adopt !== "never") {
            releaseJob();
            if ((await readFile(winner.boardPath, "utf8")) !== seed)
              throw new ToolError("Repair candidate changed", "precondition");
            adoption = await adoptRoute({
              routeCandidate: true,
              candidate: winner.boardPath,
              board: pcbRel,
              reason: args.reason ?? "guarded routing repair",
              ...(args.locksApproved ? { locks_approved: args.locksApproved } : {}),
            });
          }
          return ok(
            [
              "Repair stopped: " +
                stop +
                ". " +
                history.length +
                " attempts. DRC errors " +
                before.errors +
                " → " +
                best.errors +
                ", opens " +
                before.unconnected +
                " → " +
                best.unconnected +
                ".",
              ...(skippedLocked.size ? [`Skipped ${skippedLocked.size} locked shorted item(s): ` +
                [...skippedLocked.values()].slice(0, 5).map(item => item.net + " " + item.id).join(", ")] : []),
              adoption?.text ?? "Source unchanged.",
              "Report: " +
                relative(project.dir, report) +
                ". Repeat board_check with parity and ERC, then re-export and check CAM. Impedance and datasheet checks remain manual.",
            ].join("\n"),
            {
              before: preview,
              best: inlineScore(best),
              convergence, padEscape, diagnostics, reservations:reservations.snapshot(),released,
              skippedLocked: [...skippedLocked.values()],
              history: history.map(step => ({
                ...step,
                ...(step.after ? { after: inlineScore(step.after) } : {}),
                ...("checks" in step && step.checks ? { checks: step.checks.slice(0, 10) } : {}),
              })),
              stop,
              candidatePath,
              adopted: !!adoption,
              ...(adoption ? { adoption: adoption.data } : {}),
              report: relative(project.dir, report),
            },
          );
        }
        const repair = args.ripConflicting
          ? conflictingCopper(boardText, before.shortIds ?? [], args.nets, args.locksApproved)
          : undefined;
        const conflictReport = repair && { removed: repair.removed, skippedLocked: repair.skippedLocked, nets: repair.nets };
        if (repair) {
          const openTargets = before.openNets.filter((n) => !args.nets?.length || args.nets.includes(n));
          const targets = repair.nets.length
            ? repair.nets
            : repair.skippedLocked.length
              ? []
              : openTargets;
          if (!targets.length)
            return ok("No eligible repair targets in scope. Board unchanged.", { ...baseline, conflictReport, variants: [] });
          args = { ...args, nets: targets };
        }
        if (intent?.data.pairs?.length) {
          const scope = args.nets?.length || args.ripNets?.length || args.ripBlockersRadiusMm
            ? [...(args.nets ?? []), ...(args.ripNets ?? [])] : undefined;
          args = { ...args, pairs: routingPairs(args.pairs, intent.data.pairs, scope) };
        }
        const perNet = buildPerNetWidths(boardText, {
          minimums: intent?.data.minWidthMm,
          widthMm: args.widthMm,
          nets: args.nets,
          perNet: args.perNet,
          pairs: args.pairs,
        });

        const variantSpecs = args.variants?.length
          ? args.variants
          : [
              {
                label: args.router === "auto" ? "auto" : args.router,
                router:
                  args.router === "auto"
                    ? await pickAutoRouter(ctx, {
                        wantKrtFeatures: Boolean(args.ripBlockersRadiusMm || args.pairs?.length),
                      })
                    : args.router,
                freeroutingPasses: args.freeroutingPasses,
                widthMm: args.widthMm,
                layers: args.layers,
              },
            ];

        // Resolve and verify every required router before starting a write.
        // Preserves explicit router choices through consent + setup and rechecks
        // project ownership, access, and board revision before continuing.
        const engineSetupReceipts: EngineReadyReceipt[] = [];
        if (ctx.services.routers) {
          const bridgeStatus = await ctx.services.design.status().catch(() => null);
          const uniqueRouters = [...new Set(variantSpecs.map((spec) => spec.router))];
          for (const requestedRouter of uniqueRouters) {
            const receipt = await ensureEngineReadyWithConsent(ctx, requestedRouter, {
              reason: `board_route requested router "${requestedRouter}" on ${pcbRel}`,
              bridgeStatus,
              continuation: {
                projectDir: project.dir,
                pcbRel,
                expectedHashes: originFiles,
                requireEditAccess: true,
              },
            });
            if (receipt.installed) engineSetupReceipts.push(receipt);
          }
        }

        const outcomes: VariantOutcome[] = [];
        for (const [index, spec] of variantSpecs.entries()) {
          if (ctx.signal.aborted) throw new ToolError("route cancelled", "cancelled");
          const label = spec.label ?? `v${index}-${spec.router}`;
          const stageDir = join(runDir, `v${index}-${spec.router}`);
          const variantPerNet =
            spec.widthMm !== undefined && spec.widthMm !== args.widthMm
              ? buildPerNetWidths(boardText, {
                  minimums: intent?.data.minWidthMm,
                  widthMm: spec.widthMm,
                  nets: args.nets,
                  perNet: args.perNet,
                  pairs: args.pairs,
                })
              : perNet;

          const outcome = await runSingleVariant(ctx, cli, {
            relocate,
            projectDir: project.dir,
            sourceDir: boardDir,
            stem: files.stem,
            pcbName,
            stageDir,
            originFiles,
            label,
            router: spec.router,
            before,
            nets: args.nets,
            unrouteFirst: args.unrouteFirst,
            locksApproved: args.locksApproved,
            repair,
            ripNets: args.ripNets,
            ripBlockersRadiusMm: args.ripBlockersRadiusMm,
            widthMm: spec.widthMm ?? args.widthMm,
            clearanceMm: args.clearanceMm,
            viaDiameterMm: args.viaDiameterMm,
            viaDrillMm: args.viaDrillMm,
            perNet: variantPerNet,
            explicitPerNet: args.perNet,
            pairs: args.pairs,
            layers: spec.layers ?? args.layers,
            freeroutingPasses: spec.freeroutingPasses ?? args.freeroutingPasses,
            timeoutMs: Math.min(1800, Math.max(5, args.timeoutSeconds)) * 1000,
            krtGridMm: spec.krtGridMm,
            krtViaCost: spec.krtViaCost,
          });
          outcomes.push(outcome);
        }

        // When router='auto' picked freerouting and it failed or timed out, fall back automatically to fab_router
        // if available so the agent doesn't lose 5 minutes to a Freerouting hang on a large board.
        if (
          !ctx.signal.aborted &&
          args.router === "auto" &&
          !args.variants?.length &&
          outcomes.length === 1 &&
          outcomes[0]!.error &&
          outcomes[0]!.router === "freerouting"
        ) {
          const status = await ctx.services.design.status().catch(() => null);
          const fabRouterAvailable = routerRuntime(
            "fab_router", ctx.services.routers?.get("fab_router"), status ?? undefined,
          ).ready;
          if (fabRouterAvailable) {
            ctx.progress(0.75, "freerouting failed; trying fab_router fallback");
            const fallbackOutcome = await runSingleVariant(ctx, cli, {
              relocate,
              projectDir: project.dir,
              sourceDir: boardDir,
              stem: files.stem,
              pcbName,
              stageDir: join(runDir, "v1-fab_router-fallback"),
              originFiles,
              label: "auto-fallback-fab_router",
              router: "fab_router",
              before,
              nets: args.nets,
              unrouteFirst: args.unrouteFirst,
              locksApproved: args.locksApproved,
              repair,
              ripNets: args.ripNets,
              ripBlockersRadiusMm: args.ripBlockersRadiusMm,
              widthMm: args.widthMm,
              clearanceMm: args.clearanceMm,
              viaDiameterMm: args.viaDiameterMm,
              viaDrillMm: args.viaDrillMm,
              perNet,
              explicitPerNet: args.perNet,
              pairs: args.pairs,
              layers: args.layers,
              freeroutingPasses: args.freeroutingPasses,
              timeoutMs: Math.min(1800, Math.max(5, args.timeoutSeconds)) * 1000,
            });
            outcomes.push(fallbackOutcome);
          }
        }

        const initial = intent && repairMetrics(boardText, intent.data);
        for (const outcome of outcomes) {
          if (!outcome.after) continue;
          const routed = await readFile(outcome.boardPath, "utf8");
          const regressions = initial && intent ? regressionsSince(initial, repairMetrics(routed, intent.data)) : [];
          checkVias(outcome, boardText, routed, regressions);
        }
        if ((await loadIntent(project.dir, files.pcb))?.sha256 !== intent?.sha256)
          throw new ToolError("Board intent changed during routing. Recheck and retry.", "precondition");
        const winner = rankVariants(outcomes);
        const adoptTarget =
          args.adopt === "always"
            ? winner
            : args.adopt === "if_better"
              ? rankVariants(outcomes.filter((o) => isVariantBetter(o, before)))
              : null;
        let adoption: Awaited<ReturnType<typeof adoptCandidate>> | null = null;
        let adoptedLabel: string | null = null;

        if (adoptTarget) {
          // Routing is finished and staged bridges are released; drop the router governor slot
          // before adoptCandidate acquires its own light save slot, otherwise low-RAM hosts
          // (< 3.5 GiB available) self-deadlock waiting for this same job to release.
          releaseJob();
          ctx.progress(0.92, `adopting winning candidate ${adoptTarget.label}`);
          adoption = await adoptRoute({
            routeCandidate: true,
            candidate: adoptTarget.boardPath,
            board: pcbRel,
            reason:
              args.reason ??
              `route (${adoptTarget.router}: ${before.unconnected}->${adoptTarget.after!.unconnected} opens)`,
            // Automatic adoption never opts into replacing changes made during routing.
            replaceNewerArg: "replaceNewer",
            ...(args.locksApproved ? { locks_approved: args.locksApproved } : {}),
          });
          adoptedLabel = adoptTarget.label;
        }

        type VariantSummaryRow =
          | {
              label: string;
              router: ConcreteRouter;
              wallSec: number;
              candidatePath: string;
              status: "failed";
              error: string;
            }
          | {
              label: string;
              router: ConcreteRouter;
              wallSec: number;
              candidatePath: string;
              status: "adopted" | "candidate";
              errors: number;
              warnings: number;
              unconnected: number;
              newErrors: number;
              newlyOpenNets: string[];
              narrowedNets: string[];
              message: string;
            };

        const summaryRows: VariantSummaryRow[] = outcomes.map((o): VariantSummaryRow =>
          o.error
            ? {
                label: o.label,
                router: o.router,
                wallSec: Number((o.wallMs / 1000).toFixed(1)),
                candidatePath: relative(project.dir, o.boardPath),
                status: "failed",
                error: o.error,
              }
            : {
                label: o.label,
                router: o.router,
                wallSec: Number((o.wallMs / 1000).toFixed(1)),
                candidatePath: relative(project.dir, o.boardPath),
                status: adoptTarget === o ? "adopted" : "candidate",
                errors: o.after!.errors,
                warnings: o.after!.warnings,
                unconnected: o.after!.unconnected,
                newErrors: o.after!.newErrors,
                newlyOpenNets: o.after!.newlyOpenNets,
                narrowedNets: o.narrowedNets,
                message: o.message,
              },
        );

        const nextAdoptArgs = winner && !winner.regressions?.length && args.adopt === "never"
          ? {
              action: "adopt" as const,
              candidatePath: relative(project.dir, winner.boardPath),
              ...(args.pcb ? { pcb: args.pcb } : {}),
            }
          : null;

        const baselineShorts = before.errorTypes.shorting_items ?? 0;
        const winnerShorts = winner?.after?.errorTypes.shorting_items ?? 0;
        const shortsNote =
          baselineShorts > 0 && !args.unrouteFirst && (!winner || winnerShorts > 0)
            ? [
                `Note: baseline already had ${baselineShorts} shorting_items error(s) on existing copper/footprints; pass ripConflicting=true (or ripNets) to clear displaced tracks before routing, or separate overlapping pads via pcb_place.`,
              ]
            : [];

        const lines = [
          `Baseline (${pcbRel}): ${before.errors} DRC errors${formatErrorBreakdown(before.errorTypes)}, ${before.unconnected} unconnected.`,
          ...(repair ? ["Conflict rip-up on staged copies: " + repair.removed.length + " item(s) on " + (repair.nets.join(", ") || "no nets") + ". Locked items skipped: " + repair.skippedLocked.length + "."] : []),
          ...(repair?.removed.slice(0, 30).map(item => "Removed " + item.net + " " + item.kind + " " + item.id) ?? []),
          ...summaryRows.map((row, index) =>
            row.status === "failed"
              ? `- ${row.label} (${row.router}, ${row.wallSec}s): FAILED — ${row.error}`
              : `- ${row.label} (${row.router}, ${row.wallSec}s): ${row.errors} errors${formatErrorBreakdown(
                  outcomes[index]?.after?.errorTypes,
                )}, ${row.unconnected} unconnected [${row.status}] (${row.candidatePath})${
                  row.newErrors ? ` | ${row.newErrors} new DRC error(s)` : ""
                }${
                  row.newlyOpenNets.length ? ` | Newly open: ${row.newlyOpenNets.slice(0, 10).join(", ")}` : ""
                }${
                  row.narrowedNets.length ? ` | WARNING narrowed: ${row.narrowedNets.join(", ")}` : ""
                }`,
          ),
          ...outcomes.filter(o => o.viaInPad?.allowed && o.viaInPad.vias.length).map(o => o.label + ": " + o.viaInPad!.text),
          ...outcomes.filter(o => o.regressions?.length).map(o => o.label + " regresses " + o.regressions!.slice(0,5).join(", ")),
          ...shortsNote,
          ...(adoption
            ? [adoption.text]
            : nextAdoptArgs
              ? [
                  `Candidate not auto-adopted (adopt=${args.adopt}). To apply best candidate: board_route ${JSON.stringify(nextAdoptArgs)}`,
                ]
              : winner
                ? ["No candidate met the automatic adoption criteria. The board is unchanged. Retained candidates can be inspected by path."]
                : ["All routing attempts failed; canonical board unchanged."]),
        ];

        if (scoreReport) lines.push("Full baseline score: " + scoreReport);
        ctx.progress(1, "done");
        return {
          ...ok(lines.join("\n"), {
            runId,
            ...baseline,
            ...(conflictReport ? { conflictReport } : {}),
            adopted: adoptedLabel,
            ...(intent ? {intent: intent.sha256, regressions: outcomes.map(o => o.regressions ?? [])} : {}),
            ...(engineSetupReceipts.length ? { engineSetup: engineSetupReceipts } : {}),
            variants: summaryRows,
            padEscape, diagnostics: outcomes.map(solverReport),
            ...(adoption ? { adoption: adoption.data } : {}),
            ...(!adoption && nextAdoptArgs
              ? {
                  nextCall: {
                    tool: "board_route",
                    arguments: nextAdoptArgs,
                  },
                }
              : {}),
          }),
          isError: !winner && outcomes.every((o) => Boolean(o.error)),
        };
      } finally {
        releaseJob();
      }
    }),
});

// Routing and repair generate isolated candidates and use the guarded adoption path.
// Unroute is a direct design edit, so it needs the same staging as pcb_copper.
const guardedUnroute = withMutationReceipt(routeTool);
export const board_route: typeof routeTool = {
  ...routeTool,
  handler: (args, ctx) => args.action === "unroute"
    ? guardedUnroute.handler(args, ctx)
    : routeTool.handler(args, ctx),
};

export const job_control = defineTool({
  name: "job_control",
  toolset: "core",
  title: "Wait for, inspect, list, or cancel durable jobs",
  description:
    "Manage long-running background jobs returned by board_route, board_eco, board_check, board_silk, or board_export. action='wait' blocks until completion or waitSeconds; 'status' reports current state and recent progress notes; 'cancel' stops a running job; 'list' lists this project's jobs.",
  inputSchema: {
    action: z.enum(["wait", "status", "cancel", "list"]).default("wait"),
    jobId: z.string().min(1).optional(),
    waitSeconds: z.number().int().min(1).default(60).describe("Wait timeout in seconds (clamped to 1..1500)."),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  handler: async ({ action, jobId, waitSeconds }, ctx) => {
    const projectId = ctx.project?.id ?? null;
    const project = ctx.project;
    if (action === "list") {
      const jobs = listDurableJobs(projectId).map((j) => ({
        jobId: j.id,
        tool: j.tool,
        state: j.state,
        elapsedSeconds: Math.round(((j.endedAt ?? Date.now()) - j.startedAt) / 1000),
        lastNotes: j.notes.slice(-5),
      }));
      const interrupted = project
        ? await listInterruptedDurableJobs(project.dir, project.workspaceDir).catch(() => [])
        : [];
      const activeIds = new Set(jobs.map((j) => j.jobId));
      const interruptedSummaries = interrupted
        .filter((r) => !activeIds.has(r.jobId))
        .map((r) => ({
          jobId: r.jobId,
          tool: r.tool,
          state: "interrupted" as const,
          startedAt: r.startedAt,
          endedAt: r.endedAt,
          error: r.error ?? "Owning process exited before job completed.",
          lastNotes: r.lastNotes.slice(-5),
        }));
      const reconciled =
        project && interruptedSummaries.length > 0
          ? await reconcilePendingMutations(project.dir, project.workspaceDir).catch(() => [])
          : [];
      const lines = [
        ...jobs.map((j) => `${j.jobId} (${j.tool}): ${j.state}, ${j.elapsedSeconds}s`),
        ...interruptedSummaries.map(
          (j) =>
            `${j.jobId} (${j.tool}): interrupted (${j.error}) — reconcile observed disk state before retrying`,
        ),
        ...reconciled.map(
          (r) => `mutation ${r.idempotencyKey} (${r.operation}): ${r.action} — ${r.detail}`,
        ),
      ];
      return ok(
        lines.length ? lines.join("\n") : "No durable jobs for this project.",
        {
          jobs,
          ...(interruptedSummaries.length ? { interrupted: interruptedSummaries } : {}),
          ...(reconciled.length ? { reconciledMutations: reconciled } : {}),
        },
      );
    }

    if (!jobId) throw new ToolError(`action='${action}' requires jobId.`, "invalid_args");
    const job = getDurableJob(jobId);
    if (!job || (projectId && job.projectId && job.projectId !== projectId)) {
      if (project) {
        const interrupted = await listInterruptedDurableJobs(
          project.dir,
          project.workspaceDir,
        ).catch(() => []);
        const match = interrupted.find((r) => r.jobId === jobId);
        if (match) {
          const reconciled = await reconcilePendingMutations(
            project.dir,
            project.workspaceDir,
          ).catch(() => []);
          const detail = [
            `Job ${match.jobId} (${match.tool}) was interrupted before completion (${match.error ?? "owning process exited"}).`,
            ...(reconciled.length
              ? reconciled.map(
                  (r) => `Reconciled ${r.operation} (${r.idempotencyKey}): ${r.action} — ${r.detail}`,
                )
              : ["Inspect current project_status and design revision before retrying; no write was replayed automatically."]),
          ].join("\n");
          return ok(detail, {
            jobId: match.jobId,
            tool: match.tool,
            state: "interrupted",
            startedAt: match.startedAt,
            endedAt: match.endedAt,
            error: match.error ?? null,
            lastNotes: match.lastNotes,
            ...(reconciled.length ? { reconciledMutations: reconciled } : {}),
          });
        }
      }
      throw new ToolError(unknownJobReason(jobId), "not_found");
    }

    if (action === "cancel") {
      const res = await cancelDurableJob(job);
      return ok(`Job ${jobId} (${job.tool}): ${res.state}${res.already ? " (already finished)" : ""}.`, {
        jobId,
        tool: job.tool,
        ...res,
      });
    }

    if (action === "status") {
      if (job.state !== "running") return settled(job);
      return stillRunning(job);
    }

    const done = await waitJob(job, Math.min(1500, Math.max(1, waitSeconds)) * 1000, ctx.signal);
    return done ? settled(job) : stillRunning(job);
  },
});

export const v2RouteTools = [board_route, job_control] as const;
