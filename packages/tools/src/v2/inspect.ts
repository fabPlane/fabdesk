import { firmwareReport } from "./firmware";
import {captureDesignRevisionFromDirectory} from "@fabdesk/board-diff";
import { loadIntent } from "./intent";
/**
 * Fabdesk v2 inspection tools: `project_status`, `pcb_inspect`, and `schematic_inspect`.
 * Direct-engine, bounded outputs, flat typed schemas, zero v1 workflow ceremony.
 */
import { toolHelp } from "./tool-help";
import { traceQuery, traceLines, traceNets, savedXml } from "./schematic-paths";
import { placementGeometry } from "@fabdesk/kicad";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { z } from "zod/v4";
import { readSavedBoardModels } from "@fabdesk/kicad";
import { parseBoard } from "@fabdesk/board-workflow";
import { formatTooNew } from "../board-adopt";
import { boardFileRows, boardLayerId, boardLayerName, FILE_READER_UNAVAILABLE, type BoardFileRows } from "../board-file-rows";
import { PROJECT_FILES, exists, jailPath, readJsonOrNull } from "../fs";
import { defineTool, ToolError } from "../registry";
import { copperBoard, quality, qualityText, referenceFacts } from "../routing-quality";
import type { DesignRow, DesignSelect, DrcReport } from "../services";
import { compactTaskComparison, compareTaskCheckpoint, taskCheckpointText } from "../task-checkpoints";
import { compactHierarchy, inspectSavedHierarchy, ok, p, table } from "../tools/common";
import { formatKicadIpcSessionDiagnostics, kicadIpcSessionDiagnostics } from "../tools/diagnostic-evidence";
import { selectSchematic } from "../tools/schematic-selection";
import {
  connectedComponentsForNet,
  distanceToRow,
  pointBounds,
  rowAabb,
  rowMatchesLayers,
  rowPoints,
  rowTouchesReferencedPads,
  rowTouchesRegion,
  values,
  type CopperIsland,
} from "../tools/spatial";

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
  idempotentHint: true,
} as const;

/**
 * Strict S-expression check for KiCad PCB files:
 * - balanced parentheses and properly terminated double-quoted strings
 * - exactly one top-level list (no trailing content or multiple root forms)
 * - root atom is exact `kicad_pcb` (rejects `(kicad_pcb_invalid ...)`)
 */
export function assertValidKicadPcbSexpr(text: string, boardRel: string): void {
  let i = 0;
  const n = text.length;
  const skipWsAndComments = () => {
    while (i < n) {
      const ch = text[i]!;
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        i++;
      } else if (ch === ";") {
        while (i < n && text[i] !== "\n") i++;
      } else {
        break;
      }
    }
  };
  skipWsAndComments();
  if (i >= n || text[i] !== "(") {
    throw new ToolError(
      `Invalid or unsupported KiCad PCB file "${boardRel}": expected a (kicad_pcb ...) S-expression.`,
      "invalid_args",
      { pcb: boardRel },
    );
  }
  i++; // consume '('
  skipWsAndComments();
  const atomStart = i;
  while (i < n && !/[\s()";]/.test(text[i]!)) i++;
  const rootAtom = text.slice(atomStart, i);
  if (rootAtom !== "kicad_pcb") {
    throw new ToolError(
      `Invalid or unsupported KiCad PCB file "${boardRel}": expected root atom "kicad_pcb", found "${rootAtom || "<empty>"}".`,
      "invalid_args",
      { pcb: boardRel, rootAtom },
    );
  }
  let depth = 1;
  let inString = false;
  while (i < n && depth > 0) {
    const ch = text[i]!;
    if (inString) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === ";") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
    }
    i++;
  }
  if (inString || depth !== 0) {
    throw new ToolError(
      `Invalid or truncated KiCad PCB file "${boardRel}": unbalanced S-expression.`,
      "invalid_args",
      { pcb: boardRel },
    );
  }
  skipWsAndComments();
  if (i < n) {
    throw new ToolError(
      `Invalid KiCad PCB file "${boardRel}": unexpected trailing content after root (kicad_pcb ...) form.`,
      "invalid_args",
      { pcb: boardRel },
    );
  }
}

function isValidKicadPcbSexpr(text: string): boolean {
  try {
    assertValidKicadPcbSexpr(text, "board.kicad_pcb");
    return true;
  } catch {
    return false;
  }
}

/**
 * Detect when the local PCB bridge is absent/unreachable (so saved-file inspection is safe),
 * without masking live bridge crashes (HTTP 502 / closed by peer / ECONNRESET), malformed inputs,
 * or auth errors.
 */
function bridgeAbsentReason(error: unknown): string | null {
  if (error instanceof ToolError && (error.code === "invalid_args" || error.code === "precondition")) {
    return null;
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (/FabPlane PCB bridge \d{3}\b|closed by peer|ECONNRESET|unauthorized|forbidden|401|403/i.test(msg)) {
    return null;
  }
  if (
    /ECONNREFUSED|ENOTFOUND|Unable to connect|ConnectionRefused|fetch failed|not running|not reachable|not configured|bridge unavailable|no pcb bridge/i.test(
      msg,
    )
  ) {
    return "PCB bridge is not running; reading saved board directly";
  }
  return null;
}

function isBridgeCompatibleKicadVersion(version: string): boolean {
  const match = version.match(/^(\d+)\.(\d+)/);
  if (!match) return true;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 10 || (major === 10 && minor >= 99);
}

export const fabplane_status = defineTool({
  name: "fabplane_status",
  scope: "global",
  toolset: "core",
  title: "Runtime and capability status",
  description:
    "Check runtime mode, access policy, selected project, and capability readiness (saved PCB, KiCad, bridge, routers, cloud). Works without a project or login.",
  inputSchema: {},
  annotations: READ_ONLY,
  handler: async (_args, ctx) => {
    const [cli, designStatus] = await Promise.all([
      ctx.services.kicad.resolveCli(ctx.signal).catch(() => null),
      ctx.services.design.status().catch((error) => ({
        url: "",
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      })),
    ]);

    const kicadCli = cli
      ? {
          state: "ready" as const,
          version: cli.version,
          path: cli.path,
          bridgeCompatible: isBridgeCompatibleKicadVersion(cli.version),
          ...(!isBridgeCompatibleKicadVersion(cli.version)
            ? {
                bridgeNote: `KiCad ${cli.version} supports matching CLI checks, but native PCB bridge workflows require the fabPlane KiCad 10.99+ build`,
              }
            : {}),
        }
      : { state: "missing" as const, bridgeCompatible: false, action: "configure_or_install" };

    const pcbBridge = designStatus.ok
      ? { state: "ready" as const, url: designStatus.url }
      : {
          state: "stopped" as const,
          ...("reason" in designStatus && designStatus.reason ? { reason: designStatus.reason } : {}),
          action: "start_bridge_or_fabdesk",
        };

    const routerSnapshots = ctx.services.routers?.list?.().routers ?? [];
    const snapshotById = new Map(routerSnapshots.map((entry) => [entry.id, entry]));
    const bridgeRouters = "routers" in designStatus ? (designStatus.routers ?? {}) : {};
    const routers: Record<string, { state: string; path?: string; reason?: string; error?: string }> = {};
    for (const id of ["freerouting", "fab_router"] as const) {
      const snap = snapshotById.get(id);
      const bridgeInfo = bridgeRouters[id];
      if (!designStatus.ok) {
        routers[id] = {
          state: snap?.ready ? "unavailable" : "missing",
          ...(snap?.path ? { path: snap.path } : {}),
          reason: snap?.ready ? "requires running PCB bridge" : "not installed and PCB bridge is stopped",
        };
      } else {
        const okFlag = bridgeInfo ? Boolean(bridgeInfo.ok) : Boolean(snap?.ready);
        routers[id] = {
          state: okFlag ? "ready" : (snap?.state === "not_installed" ? "missing" : "unavailable"),
          ...(snap?.path ? { path: snap.path } : {}),
          ...(bridgeInfo?.reason ? { reason: bridgeInfo.reason } : snap?.error ? { error: snap.error } : {}),
        };
      }
    }
    for (const entry of routerSnapshots) {
      if (entry.id === "atlc" || entry.id === "freerouting" || entry.id === "fab_router") continue;
      routers[entry.id] = {
        state: entry.ready ? "ready" : (entry.state === "not_installed" ? "missing" : entry.state),
        ...(entry.path ? { path: entry.path } : {}),
        ...(entry.error ? { error: entry.error } : {}),
      };
    }

    const cloud = ctx.principal
      ? { state: "ready" as const, email: ctx.principal.email }
      : { state: "signed_out" as const, action: "login_for_cloud_tools" };

    const projectInfo = ctx.project
      ? {
          id: ctx.project.id,
          name: ctx.project.name,
          dir: ctx.project.reviewSource ?? ctx.project.dir,
          externalKicad: Boolean(ctx.project.externalKicad || ctx.project.id.startsWith("ext_")),
        }
      : null;

    const payload = {
      contractVersion: 1,
      version: ctx.services.version,
      runtime: ctx.services.runtimeMode ?? "standalone",
      access: ctx.accessMode ?? "edit",
      project: projectInfo,
      capabilities: {
        savedPcb: { state: "ready" as const },
        kicadCli,
        pcbBridge,
        routers,
        cloud,
      },
    };

    const lines = [
      `fabPlane ${payload.version} (${payload.runtime}, access=${payload.access})`,
      projectInfo
        ? `Project: "${projectInfo.name}" (${projectInfo.id}) at ${projectInfo.dir}`
        : "Project: none selected (pass `project` with a directory or .kicad_pcb file path to inspect a board)",
      `Saved PCB reader: ready`,
      `KiCad CLI: ${kicadCli.state}${cli ? ` (${cli.version})` : ""}`,
      `PCB bridge: ${pcbBridge.state}${designStatus.ok ? ` (${designStatus.url})` : ""}`,
      `Routers: ${Object.entries(routers).map(([id, r]) => `${id}=${r.state}`).join(", ")}`,
      `Cloud: ${cloud.state}`,
    ];

    return ok(lines.join("\n"), payload);
  },
});

async function fileMeta(path: string): Promise<{ exists: boolean; sha256?: string }> {
  try {
    const bytes = await readFile(path);
    return { exists: true, sha256: createHash("sha256").update(bytes).digest("hex") };
  } catch {
    return { exists: false };
  }
}

export const project_status = defineTool({
  name: "project_status",
  toolset: "core",
  title: "Project, KiCad, and router status",
  description:
    "Inspect project files (with SHA-256 hashes), KiCad CLI version, PCB bridge readiness, installed/bundled routers (freerouting, fab_router, krt, tracemaker), latest DRC summary, and baseline checkpoint comparison.",
  inputSchema: {
    help: z.string().trim().min(1).max(120).optional().describe("PCB keywords, tool or tool.field, e.g. board_check.mating."),
  },
  annotations: READ_ONLY,
  handler: async ({ help }, ctx) => {
    if (help) {
      const { V2_CORE_TOOLS } = await import("./index");
      const {isToolAllowedInMode} = await import("../access-policy");
      return ok(toolHelp(help, V2_CORE_TOOLS.filter(t=>isToolAllowedInMode(t,ctx.accessMode ?? "edit"))));
    }
    const project = ctx.requireProject();
    const manifest = project.manifest();
    let intent: Awaited<ReturnType<typeof loadIntent>> = null;
    let intentError: string | null = null;
    try {
      intent = await loadIntent(project.dir, p(project, PROJECT_FILES.boardPcb));
    } catch (error) {
      intentError = error instanceof Error ? error.message : String(error);
    }
    const [pcb, sch, pro, netlist, cli, designStatus] = await Promise.all([
      fileMeta(p(project, PROJECT_FILES.boardPcb)),
      fileMeta(p(project, PROJECT_FILES.boardSch)),
      fileMeta(p(project, PROJECT_FILES.boardPro)),
      fileMeta(p(project, PROJECT_FILES.netlistJson)),
      ctx.services.kicad.resolveCli(ctx.signal).catch(() => null),
      ctx.services.design.status().catch((error) => ({
        url: "",
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      })),
    ]);

    const sketches = (await readdir(p(project, PROJECT_FILES.sketches)).catch(() => [])).filter((f) =>
      /\.(png|jpe?g|svg)$/i.test(f),
    );
    const drc = await readJsonOrNull<DrcReport & {pcbRevision?: {sha256?: string}}>(
      p(project, PROJECT_FILES.reports, "drc.json"),
    );
    const checkedHash = drc?.pcbRevision?.sha256;
    const drcBoard = !checkedHash || !pcb.sha256 ? "unverified"
      : checkedHash === pcb.sha256 ? "same PCB bytes" : "different PCB bytes";

    let taskComparison: Awaited<ReturnType<typeof compareTaskCheckpoint>> = null;
    let taskComparisonError: string | null = null;
    try {
      taskComparison = await compareTaskCheckpoint(project);
    } catch (error) {
      taskComparisonError = error instanceof Error ? error.message : String(error);
    }

    const routerSnapshots = ctx.services.routers?.list?.().routers ?? [];
    const snapshotById = new Map(routerSnapshots.map((entry) => [entry.id, entry]));
    const bridgeRouters = "routers" in designStatus ? (designStatus.routers ?? {}) : {};
    const bridgeRouterStatus = (id: "freerouting" | "fab_router") => {
      const bridge = bridgeRouters[id];
      const snap = snapshotById.get(id);
      const bridgeUp = Boolean(designStatus.ok);
      const okFlag = bridgeUp && (bridge ? Boolean(bridge.ok) : snap ? Boolean(snap.ready) : true);
      const state = !bridgeUp ? "unavailable" : (snap?.state ?? (okFlag ? "ready" : "unavailable"));
      const reason =
        bridge?.reason ??
        (!bridgeUp && "reason" in designStatus && typeof designStatus.reason === "string"
          ? designStatus.reason
          : undefined);
      return {
        ok: okFlag,
        ready: okFlag,
        state,
        ...(snap?.path ? { path: snap.path } : {}),
        ...(reason ? { reason } : snap?.error ? { error: snap.error } : {}),
      };
    };
    const routers: Record<string, { ok?: boolean; ready?: boolean; state?: string; path?: string; error?: string; reason?: string }> = {
      freerouting: bridgeRouterStatus("freerouting"),
      fab_router: bridgeRouterStatus("fab_router"),
    };
    for (const entry of routerSnapshots) {
      if (entry.id === "freerouting" || entry.id === "fab_router") continue;
      routers[entry.id] = {
        ok: entry.ready,
        ready: entry.ready,
        state: entry.state,
        ...(entry.path ? { path: entry.path } : {}),
        ...(entry.error ? { error: entry.error } : {}),
      };
    }

    const files = {
      "board.kicad_pcb": pcb,
      "board.kicad_sch": sch,
      "board.kicad_pro": pro,
      "circuit.netlist.json": netlist,
    };

    const routerSummary = Object.entries(routers)
      .filter(([id]) => id !== "atlc")
      .map(([id, info]) => `${id}=${info.ok ? `ready (${info.state ?? "available"})` : (info.state ?? "unavailable")}`)
      .join(", ");

    const lines = [
      `Project "${project.name}" (${project.id}) at ${project.reviewSource ?? project.dir}`,
      `Board: ${manifest.board.layers !== undefined ? `${manifest.board.layers} copper layer(s)` : "copper layers not fixed"}${manifest.board.widthMm ? `, ${manifest.board.widthMm}x${manifest.board.heightMm ?? "?"} mm` : ""}`,
      `Files: ${Object.entries(files)
        .map(([name, info]) => `${name}=${info.exists ? info.sha256!.slice(0, 8) : "absent"}`)
        .join(", ")}`,
      `KiCad CLI: ${cli ? `${cli.version} (${cli.path})` : "unavailable"}`,
      `PCB bridge: ${designStatus.ok ? `ready (${designStatus.url})` : `unavailable (${designStatus.reason ?? "not running"})`}`,
      `Routers: ${routerSummary}`,
      ...(intentError ? ["Design intent unavailable: " + intentError] : []),
      ...(intent ? ["Design intent " + intent.file + " (" + intent.sha256.slice(0,8) + "): " + JSON.stringify(intent.data).slice(0,1000)] : []),
      ...(sketches.length ? [`Sketches: ${sketches.map((s) => `${PROJECT_FILES.sketches}/${s}`).join(", ")}`] : []),
      ...(drc?.counts
        ? [`Last DRC (${drcBoard}): ${drc.counts.errors} errors, ${drc.counts.warnings} warnings, ${drc.counts.unconnected} unconnected`]
        : []),
      ...(taskComparisonError
        ? [`Baseline comparison unavailable: ${taskComparisonError}`]
        : taskComparison
          ? [taskCheckpointText(taskComparison)]
          : []),
    ];

    return ok(lines.join("\n"), {
      id: project.id,
      name: project.name,
      dir: project.reviewSource ?? project.dir,
      designRevision:(await captureDesignRevisionFromDirectory(project.dir)).revisionId,
      board: manifest.board,
      files,
      kicadCli: cli ? { version: cli.version, path: cli.path } : null,
      bridge: designStatus,
      routers,
      sketches: sketches.map((s) => `${PROJECT_FILES.sketches}/${s}`),
      intent: intentError ? { error: intentError } : intent,
      lastDrc: drc?.counts ?? null,
      lastDrcBoard: drc?.counts ? drcBoard : null,
      taskComparison: taskComparisonError ? { error: taskComparisonError } : compactTaskComparison(taskComparison),
    });
  },
});

const PcbInspectKind = z.enum([
  "components",
  "nets",
  "pads",
  "vias",
  "tracks",
  "zones",
  "keepouts",
  "board_geometry",
  "footprint_geometry",
  "texts",
  "unrouted",
  "outline",
  "routing_quality",
]);

const DEFAULT_PCB_KINDS: z.infer<typeof PcbInspectKind>[] = [
  "components",
  "pads",
  "tracks",
  "vias",
  "unrouted",
];

const REFERENCE_UNSUPPORTED = new Set<string>(["keepouts", "board_geometry", "texts", "outline"]);
const REFERENCE_COPPER = new Set<string>(["tracks", "vias", "zones", "unrouted"]);

type DesignRulesSummary = {
  projectFile: string;
  copperLayers: string[];
  rules: Record<string, unknown>;
  netClasses: Array<Record<string, unknown>>;
};

async function readNativeRulesSummary(
  projectDir: string,
  boardPath: string,
  boardText: string,
): Promise<DesignRulesSummary | null> {
  const adjacentPro = boardPath.replace(/\.kicad_pcb$/i, ".kicad_pro");
  const rootPro = join(projectDir, PROJECT_FILES.boardPro);
  const proPath = (await exists(adjacentPro)) ? adjacentPro : rootPro;
  const projectFile = relative(projectDir, proPath) || PROJECT_FILES.boardPro;
  const pro = await readJsonOrNull<Record<string, unknown>>(proPath);
  const copperLayers = (() => {
    try {
      return parseBoard(boardText).copperLayers;
    } catch {
      return [];
    }
  })();
  if (!pro) {
    return copperLayers.length ? { projectFile, copperLayers, rules: {}, netClasses: [] } : null;
  }
  const boardSection = (pro["board"] ?? {}) as Record<string, unknown>;
  const designSettings = (boardSection["design_settings"] ?? {}) as Record<string, unknown>;
  const rules = (designSettings["rules"] ?? {}) as Record<string, unknown>;
  const netSettings = (pro["net_settings"] ?? {}) as Record<string, unknown>;
  const classesRaw = Array.isArray(netSettings["classes"]) ? netSettings["classes"] : [];
  const netClasses = classesRaw.slice(0, 30).map((entry) => {
    const c = (entry ?? {}) as Record<string, unknown>;
    return {
      name: c["name"],
      clearance: c["clearance"],
      track_width: c["track_width"],
      via_diameter: c["via_diameter"],
      via_drill: c["via_drill"],
      diff_pair_width: c["diff_pair_width"],
      diff_pair_gap: c["diff_pair_gap"],
    };
  });
  return {
    projectFile,
    copperLayers,
    rules,
    netClasses,
  };
}

export const pcb_inspect = defineTool({
  name: "pcb_inspect",
  boardScoped: true,
  toolset: "core",
  title: "Inspect PCB geometry, nets, outline, rules, and routing quality",
  description:
    "Inspect bounded facts from the saved PCB by kind, reference, net, layer, region, or point/radius. Components include padBbox and available courtyardBbox in board mm. Supports outline (exact bounds + edgeIds for pcb_outline), routing_quality (per-net widths, lengths, vias, diff pairs), islandsOfNet (copper connectivity islands), includeRules (.kicad_pro design rules & netclasses), and mechanical (3D model bounds/coverage).",
  inputSchema: {
    kinds: z.array(PcbInspectKind).min(1).max(13).optional(),
    references: z.array(z.string().min(1)).max(100).optional(),
    nets: z.array(z.string().min(1)).max(100).optional(),
    layers: z.array(z.union([z.string().min(1), z.number().int()])).max(64).optional(),
    region: z
      .strictObject({
        minX: z.number().finite(),
        minY: z.number().finite(),
        maxX: z.number().finite(),
        maxY: z.number().finite(),
      })
      .optional(),
    near: z
      .strictObject({
        x: z.number().finite(),
        y: z.number().finite(),
        radius: z.number().positive().max(1000),
      })
      .optional(),
    islandsOfNet: z.array(z.string().min(1)).max(20).optional(),
    includeRules: z
      .boolean()
      .default(false)
      .describe("Read native .kicad_pro design rules, netclasses, and copper layer stack."),
    mechanical: z
      .boolean()
      .default(false)
      .describe("Measure 3D model coverage, board-space bounds, and overlap candidates via kicad-cli."),
    pcb: z.string().min(1).optional().describe("Project-relative .kicad_pcb path; defaults to board.kicad_pcb."),
    limitPerKind: z.number().int().min(1).default(50).describe("Max rows returned per kind (clamped to 200)."),
  },
  annotations: READ_ONLY,
  handler: async (
    { kinds, references, nets, layers, region, near, islandsOfNet, includeRules, mechanical, pcb, limitPerKind },
    ctx,
  ) => {
    const project = ctx.requireProject();
    const cappedLimit = Math.min(limitPerKind, 200);
    if (region && (region.maxX < region.minX || region.maxY < region.minY)) {
      throw new ToolError("region max coordinates must be >= min coordinates", "invalid_args");
    }

    const requestedKinds = kinds ?? DEFAULT_PCB_KINDS;
    const wantQuality = requestedKinds.includes("routing_quality");
    const wantOutline = requestedKinds.includes("outline");
    const queryKinds = requestedKinds.filter(
      (k): k is Exclude<DesignSelect, "outline"> => k !== "routing_quality" && k !== "outline",
    );

    const rootBoardPath = p(project, PROJECT_FILES.boardPcb);
    const boardPath = pcb ? await jailPath(project.dir, pcb) : rootBoardPath;
    const boardRel = relative(project.dir, boardPath).split(sep).join("/") || PROJECT_FILES.boardPcb;
    const isNonRootBoard = boardPath !== rootBoardPath;
    let boardBytes: Buffer | null = null;
    let revision: string | null = null;
    try {
      boardBytes = await readFile(boardPath);
      revision = createHash("sha256").update(boardBytes).digest("hex");
    } catch {
      revision = null;
    }

    if (revision === null || !boardBytes) {
      return ok(`PCB file ${boardRel} does not exist yet.`, {
        pcb: boardRel,
        revision: null,
        results: {},
      });
    }

    const boardText = boardBytes.toString("utf8");
    const refSet = references ? new Set(references.map((v) => v.toLowerCase())) : null;
    const netSet = nets ? new Set(nets.map((v) => v.toLowerCase())) : null;
    const layerSet = layers
      ? new Set(
          layers.flatMap((v) => {
            const raw = String(v);
            const id = typeof v === "number" ? v : boardLayerId(raw);
            const name = boardLayerName(v);
            return [raw, String(id), name];
          }),
        )
      : null;

    const formatRowLayers = (row: DesignRow): DesignRow => {
      const hasNumericLayer = typeof row["layer"] === "number";
      const hasNumericLayers = Array.isArray(row["layers"]) && row["layers"].some((l) => typeof l === "number");
      if (!hasNumericLayer && !hasNumericLayers) return row;
      return {
        ...row,
        ...(hasNumericLayer ? { layer: boardLayerName(row["layer"] as number) } : {}),
        ...(hasNumericLayers
          ? {
              layers: (row["layers"] as Array<number | string>).map((l) =>
                typeof l === "number" ? boardLayerName(l) : l,
              ),
            }
          : {}),
      };
    };

    const buildFileReader = (reason: string): { reason: string; rows: BoardFileRows } => {
      assertValidKicadPcbSexpr(boardText, boardRel);
      return { reason, rows: boardFileRows(boardText) };
    };

    const fallback: { reader: { reason: string; rows: BoardFileRows } | null } = {
      reader: isNonRootBoard ? buildFileReader(`selected non-root PCB ${boardRel}`) : null,
    };
    let liveQuerySucceeded = false;
    const runQuery = async (kind: Exclude<DesignSelect, "outline">): Promise<DesignRow[] | null> => {
      if (!fallback.reader) {
        try {
          const liveRows = await ctx.services.design.query(project.dir, kind);
          liveQuerySucceeded = true;
          return liveRows;
        } catch (error) {
          // Never mix live bridge results with saved-file fallback mid-inspection.
          if (liveQuerySucceeded) throw error;
          const reason = formatTooNew(error) ?? bridgeAbsentReason(error);
          if (!reason) throw error;
          fallback.reader = buildFileReader(reason);
        }
      }
      return fallback.reader.rows.rows(kind);
    };

    const sections: string[] = [`PCB (${boardRel}) revision: ${revision}`];
    const results: Record<string, { total: number; returned: number; truncated: boolean; rows: DesignRow[] }> = {};
    const unavailable: Record<string, string> = {};
    const allPoints: Array<{ x: number; y: number }> = [];

    const allPads = refSet ? await runQuery("pads") : null;
    const referencedPads = allPads && refSet
      ? allPads.filter((row) => values(row, ["component"]).some((v) => refSet.has(v.toLowerCase())))
      : [];
    const referencedNetNames = new Set(
      referencedPads.flatMap((pad) => values(pad, ["net", "name"]).map((v) => v.toLowerCase())).filter(Boolean),
    );

    for (const kind of queryKinds) {
      const rows = kind === "pads" && allPads ? allPads : await runQuery(kind);
      if (!rows) {
        unavailable[kind] = FILE_READER_UNAVAILABLE[kind] ?? `${kind} requires the PCB bridge`;
        continue;
      }
      const boardWideUnfiltered = Boolean(refSet && REFERENCE_UNSUPPORTED.has(kind));
      const filtered = rows.filter((row) => {
        if (refSet && !boardWideUnfiltered) {
          const matched =
            kind === "nets"
              ? values(row, ["net", "name"]).some((v) => referencedNetNames.has(v.toLowerCase()))
              : REFERENCE_COPPER.has(kind)
                ? rowTouchesReferencedPads(kind, row, referencedPads)
                : values(row, [
                    "ref",
                    "reference",
                    "component",
                    ...(kind === "footprint_geometry" ? ["owner"] : []),
                  ]).some((v) => refSet.has(v.toLowerCase()));
          if (!matched) return false;
        }
        if (netSet && !values(row, ["net", "name"]).some((v) => netSet.has(v.toLowerCase()))) return false;
        if (layerSet && !rowMatchesLayers(row, layerSet)) return false;
        const pts = rowPoints(row);
        if (region && !rowTouchesRegion(row, pts, region)) return false;
        if (near && (pts.length === 0 || distanceToRow({ x: near.x, y: near.y }, pts) > near.radius)) return false;
        return true;
      });
      const shown = filtered.slice(0, cappedLimit).map(formatRowLayers);
      if (kind === "components" && shown.length) {
        const bounds = isValidKicadPcbSexpr(boardText)
          ? new Map(placementGeometry(boardText).footprints.map((f) => [f.ref, f]))
          : null;
        let omittedUnverifiedGeometry = false;
        for (const row of shown) {
          // 1. Live geometry already present on the row is authoritative; preserve it.
          if (row["padBbox"] !== undefined && row["courtyardBbox"] !== undefined) continue;
          // 2. Saved-file geometry enrichment is only permitted when reading from the saved revision
          //    or when the live row explicitly confirms equivalence with this saved revision.
          const savedRevisionConfirmed = Boolean(fallback.reader) || row["boardRevision"] === revision;
          if (!savedRevisionConfirmed) {
            if (row["padBbox"] === undefined) omittedUnverifiedGeometry = true;
            continue;
          }
          const ref = String(row["ref"] ?? row["reference"]);
          const f = bounds?.get(ref);
          if (!f) continue;
          if (row["padBbox"] === undefined) row["padBbox"] = f.padBbox;
          if (row["courtyardBbox"] === undefined && f.courtyardBbox) row["courtyardBbox"] = f.courtyardBbox;
        }
        if (omittedUnverifiedGeometry) {
          unavailable["component_geometry"] =
            "saved-file padBbox/courtyardBbox omitted for live bridge components without confirmed saved-revision equivalence";
        }
      }
      allPoints.push(...shown.flatMap(rowPoints));
      results[kind] = {
        total: filtered.length,
        returned: shown.length,
        truncated: filtered.length > shown.length,
        rows: shown.map((row) => {
          if (!region && !near) return row;
          const aabb = rowAabb(row, rowPoints(row));
          return aabb ? { ...row, aabb } : row;
        }),
      };
      sections.push(
        `${kind}: ${filtered.length}${filtered.length > shown.length ? ` (showing ${shown.length})` : ""}${
          boardWideUnfiltered ? " (board-wide; references filter not applied)" : ""
        }${shown.length ? `\n${table(shown)}` : ""}`,
      );
    }

    let outlineInfo:
      | {
          edgeIds: string[];
          bounds: { minX: number; minY: number; maxX: number; maxY: number; widthMm: number; heightMm: number } | null;
          edges: DesignRow[];
        }
      | undefined;
    if (wantOutline) {
      const bg = (await runQuery("board_geometry")) ?? [];
      const edgeRows = bg
        .filter((row) => {
          const rawLayer = row["layer"] ?? row["layerName"] ?? "";
          const named = (typeof rawLayer === "number" ? boardLayerName(rawLayer) : String(rawLayer)).toLowerCase();
          return (
            named === "edge.cuts" ||
            named.includes("edge.cuts") ||
            named.includes("edge_cuts") ||
            rawLayer === 47 ||
            String(rawLayer) === "47"
          );
        })
        .map(formatRowLayers);
      const edgePoints = edgeRows.flatMap(rowPoints);
      const b = pointBounds(edgePoints);
      const parsedOutline =
        !b && fallback.reader && isValidKicadPcbSexpr(boardText)
          ? (() => {
              try {
                return parseBoard(boardText).outline;
              } catch {
                return null;
              }
            })()
          : null;
      const bounds = b
        ? {
            ...b,
            widthMm: Number((b.maxX - b.minX).toFixed(4)),
            heightMm: Number((b.maxY - b.minY).toFixed(4)),
          }
        : parsedOutline
          ? {
              minX: Number(parsedOutline.minX.toFixed(4)),
              minY: Number(parsedOutline.minY.toFixed(4)),
              maxX: Number(parsedOutline.maxX.toFixed(4)),
              maxY: Number(parsedOutline.maxY.toFixed(4)),
              widthMm: Number((parsedOutline.maxX - parsedOutline.minX).toFixed(4)),
              heightMm: Number((parsedOutline.maxY - parsedOutline.minY).toFixed(4)),
            }
          : null;
      const edgeIds = edgeRows
        .map((row) => String(row["id"] ?? row["uuid"] ?? ""))
        .filter(Boolean);
      outlineInfo = { edgeIds, bounds, edges: edgeRows.slice(0, cappedLimit) };
      sections.push(
        bounds
          ? `outline: ${bounds.widthMm} x ${bounds.heightMm} mm (${bounds.minX},${bounds.minY})..(${bounds.maxX},${bounds.maxY}), ${edgeIds.length} edge primitive(s)`
          : `outline: ${edgeRows.length} Edge.Cuts item(s) (bounds unavailable)`,
      );
    }

    let routingQualityData: unknown;
    let routingQualitySummary: string | null = null;
    if (wantQuality) {
      const copper = copperBoard(boardText);
      const facts = quality(copper, nets ?? copper.nets, [], await referenceFacts(project.dir, copper.revision));
      routingQualityData = {
        ...facts,
        source: { reader: "file" as const, pcb: boardRel, revision },
      };
      routingQualitySummary = qualityText(facts);
    }

    let islands: CopperIsland[] | undefined;
    if (islandsOfNet?.length) {
      const copper = {
        pads: (await runQuery("pads")) ?? [],
        vias: (await runQuery("vias")) ?? [],
        tracks: (await runQuery("tracks")) ?? [],
        zones: (await runQuery("zones")) ?? [],
      };
      islands = islandsOfNet.flatMap((net) => connectedComponentsForNet(net, copper));
      if (islands.length) {
        sections.push(
          `islands: ${islands
            .map((isl) => `${isl.net}#${isl.id} (${isl.pads.length} pads, ${isl.vias.length} vias, ${isl.tracks} tracks)`)
            .join("; ")}`,
        );
      }
    }

    if (routingQualitySummary !== null) {
      const provenanceNote = liveQuerySucceeded
        ? ` (computed from saved file ${boardRel} @ ${revision.slice(0, 8)}, separate from live bridge state)`
        : "";
      sections.push(`${routingQualitySummary}${provenanceNote}`);
    }

    let rulesSummary: DesignRulesSummary | null | undefined;
    if (includeRules) {
      rulesSummary = await readNativeRulesSummary(project.dir, boardPath, boardText);
      if (rulesSummary) {
        sections.push(
          `rules (${rulesSummary.projectFile}): copper layers=[${rulesSummary.copperLayers.join(", ")}], ${rulesSummary.netClasses.length} netclass(es)`,
        );
      }
    }

    let mechanicalReport: unknown;
    if (mechanical) {
      const cli = await ctx.services.kicad.resolveCli(ctx.signal).catch(() => null);
      if (cli) {
        const scratchDir = await mkdtemp(join(tmpdir(), "fabdesk-v2-mech-"));
        try {
          mechanicalReport = await ctx.services.kicad.measureMechanical(cli, {
            projectDir: project.dir,
            board: boardPath,
            scratchDir,
            signal: ctx.signal,
          });
          const fpCount = readSavedBoardModels(boardText).length;
          sections.push(`mechanical: measured (${fpCount} footprints inspected)`);
        } finally {
          await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
        }
      } else {
        sections.push("mechanical: unavailable (kicad-cli not found)");
      }
    }

    for (const [kind, why] of Object.entries(unavailable)) {
      sections.push(`${kind}: unavailable (${why})`);
    }

    const copperLayers = (() => {
      if (!fallback.reader) return [];
      try {
        return isValidKicadPcbSexpr(boardText) ? parseBoard(boardText).copperLayers : [];
      } catch {
        return [];
      }
    })();

    const effectiveReader = fallback.reader || !liveQuerySucceeded ? "file" : "bridge";

    return ok(sections.join("\n\n"), {
      pcb: boardRel,
      revision,
      ...(copperLayers.length ? { copperLayers } : {}),
      coordinateSystem: { units: "mm", origin: "KiCad board origin", x: "right", y: "down" },
      bounds: pointBounds(allPoints),
      results,
      ...(outlineInfo ? { outline: outlineInfo } : {}),
      ...(routingQualityData ? { routingQuality: routingQualityData } : {}),
      ...(islands ? { islands } : {}),
      ...(rulesSummary ? { designRules: rulesSummary } : {}),
      ...(mechanicalReport ? { mechanical: mechanicalReport } : {}),
      ...(Object.keys(unavailable).length ? { unavailable } : {}),
      reader: effectiveReader,
      ...(fallback.reader ? { fileReaderReason: fallback.reader.reason } : {}),
    });
  },
});

export const schematic_inspect = defineTool({
  name: "schematic_inspect",
  boardScoped: true,
  toolset: "core",
  title: "Inspect native schematic",
  description:
    "Inspect the saved KiCad schematic hierarchy (detail=summary) or bounded live sheet objects (detail=authoring|full, or filtered by references/netNames/objectIds). Use traces to follow a pin to a supply or signal through series R/L/FB components. Pin coordinates are absolute sheet millimetres.",
  inputSchema: {
    firmwareMcu: z.string().min(1).optional().describe("MCU reference for saved XML pinmap and BME280 strap conflicts."),
    traces: z.array(traceQuery).min(1).max(16).optional(),
    detail: z.enum(["summary", "authoring", "full"]).default("summary"),
    sheet: z.string().min(1).optional(),
    references: z.array(z.string().min(1)).max(200).default([]),
    netNames: z.array(z.string().min(1)).max(200).default([]),
    objectIds: z.array(z.string().min(1)).max(1000).default([]),
    kinds: z
      .array(z.enum(["symbols", "pins", "wires", "labels", "junctions", "noConnects", "texts"]))
      .default(["symbols", "pins", "wires", "labels", "junctions", "noConnects", "texts"]),
    expand: z.enum(["none", "nets"]).default("none"),
    limit: z.number().int().min(1).optional().describe("Max returned objects (clamped to 2000)."),
    sheetOffset: z.number().int().nonnegative().default(0),
    sheetLimit: z.number().int().min(1).default(25).describe("Max sheets in hierarchy summary (clamped to 50)."),
  },
  annotations: READ_ONLY,
  handler: async (
    { firmwareMcu, traces, detail, sheet, references, netNames, objectIds, kinds, expand, limit, sheetOffset, sheetLimit },
    ctx,
  ) => {
    const project = ctx.requireProject();
    const cappedSheetLimit = Math.min(sheetLimit, 50);
    const targeted = references.length + netNames.length + objectIds.length > 0;
    if (ctx.board && (detail !== "summary" || sheet || targeted)) {
      throw new ToolError(
        "Assembly member schematic inspection supports detail=summary only.",
        "precondition",
      );
    }

    const hierarchy = await inspectSavedHierarchy(ctx, project, undefined, {ownedFilesOnly: !!traces || !!firmwareMcu});
    if (ctx.board) await ctx.runInScope!(async () => {});
    const hierarchySummary = compactHierarchy(hierarchy, sheetOffset, cappedSheetLimit);

    if (firmwareMcu) {
      if (ctx.board || traces || targeted || sheet || detail !== "summary" || !hierarchy.complete)
        throw new ToolError(
          "Use firmwareMcu alone on a complete saved project hierarchy.",
          "precondition",
        );
      const firmware = firmwareReport(await savedXml(ctx, hierarchy), firmwareMcu);
      if (!firmware.pinmap.length)
        throw new ToolError("No XML endpoints for this MCU.", "invalid_args");
      return ok(
        [
          firmwareMcu + " pinmap: " + firmware.pinmap.length + " endpoints",
          ...firmware.straps.map(
            (s) =>
              s.ref +
              " " +
              (s.address ?? "unresolved") +
              " conflicting labels: " +
              s.conflicts.join(", "),
          ),
        ].join("\n"),
        { hierarchy: hierarchySummary, firmware },
      );
    }
    if (traces) {
      if (ctx.board || targeted || sheet || detail !== "summary" || !hierarchy.complete)
        throw new ToolError("Use traces alone on a complete saved project hierarchy.", "precondition");
      const xml = await savedXml(ctx, hierarchy);
      const rows = traceNets(xml, traces);
      return ok(traceLines(rows).join("\n"), { hierarchy: hierarchySummary, traces: rows });
    }

    if (detail === "summary" && !targeted) {
      const text = `Saved schematic hierarchy ${hierarchy.complete ? "complete" : "INCOMPLETE"} (${hierarchy.aggregateRevision.slice(0, 12)}): ${hierarchy.counts.components} components, ${hierarchy.counts.nets} nets, ${hierarchy.counts.sheets} sheet(s).`;
      return {
        text,
        json: {
          scope: "complete-saved-hierarchy",
          hierarchy: hierarchySummary,
        },
        isError: false,
      };
    }

    const formatSheetHints = () => {
      const sheets = hierarchySummary.sheets ?? [];
      if (!sheets.length) return "";
      const list = sheets
        .slice(0, 15)
        .map((s) => `${s.hierarchyPath}${s.name ? ` (${s.name})` : ""}${s.nativePath ? ` [${s.nativePath}]` : ""}`)
        .join(", ");
      return ` Available sheets: ${list}.`;
    };

    let source: Awaited<ReturnType<typeof ctx.services.design.schematicInspect>>;
    try {
      source = await ctx.services.design.schematicInspect(project.dir, sheet);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (sheet && /sheet.*not found/i.test(msg)) {
        throw new ToolError(`${msg}.${formatSheetHints()}`, "invalid_args");
      }
      throw error;
    }
    const effectiveLimit = Math.min(limit ?? (targeted ? 500 : 200), 2000);
    let selection: ReturnType<typeof selectSchematic>;
    try {
      selection = selectSchematic(source, {
        references,
        netNames,
        objectIds,
        kinds: detail === "authoring" && !targeted ? kinds.filter((k) => k === "symbols" || k === "pins") : kinds,
        expand,
        limit: effectiveLimit,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/unknown component/i.test(msg)) {
        const refsOnSheet = [...new Set(source.symbols.map((s) => s.reference))].slice(0, 40);
        const refHint = refsOnSheet.length ? ` References on this sheet: ${refsOnSheet.join(", ")}.` : "";
        const multiHint = hierarchy.counts.sheets > 1 ? formatSheetHints() : "";
        throw new ToolError(`${msg}.${refHint}${multiHint}`, "invalid_args");
      }
      if (/unknown net/i.test(msg)) {
        const allNets = [...new Set(source.nets.map((n) => n.name).filter(Boolean))];
        const needles = netNames.map((n) => n.toLowerCase());
        const close = allNets.filter((name) => {
          const lower = name.toLowerCase();
          return needles.some((q) => lower.includes(q) || q.includes(lower));
        });
        const shownNets = [...new Set([...close, ...allNets])].slice(0, 25);
        const netHint = shownNets.length
          ? ` Available nets on this sheet: ${shownNets.join(", ")}${allNets.length > shownNets.length ? ` (+${allNets.length - shownNets.length} more)` : ""}.`
          : "";
        const multiHint = hierarchy.counts.sheets > 1 ? formatSheetHints() : "";
        throw new ToolError(`${msg}.${netHint}${multiHint}`, "invalid_args");
      }
      throw error;
    }
    const snapshot = { ...source, ...selection };
    const symbolRows = snapshot.symbols.map((symbol) => ({
      ref: symbol.reference,
      value: symbol.value,
      symbol: symbol.libId,
      footprint: symbol.footprint,
      at: `${symbol.position.x},${symbol.position.y}`,
      pins: symbol.pins
        .map((pin) => `${pin.number}${pin.name ? `/${pin.name}` : ""}@${pin.position.x},${pin.position.y}`)
        .join(" "),
    }));

    const text = [
      `Sheet ${snapshot.scope?.hierarchyPath ?? "/"} (IPC rev ${snapshot.revision}): ${source.symbols.length} symbols, ${source.wires.length} wires, ${source.localLabels.length} local/${source.globalLabels.length} global labels, ${source.nets.length} nets.`,
      `Returned ${snapshot.selection.returned}/${snapshot.selection.matched} objects${snapshot.selection.truncated ? " (truncated; narrow selectors or raise limit)" : ""}.`,
      formatKicadIpcSessionDiagnostics(snapshot.erc),
      ...(symbolRows.length ? [table(symbolRows)] : ["No matching symbols."]),
    ].join("\n\n");

    const { erc: _ipcErc, ...rest } = snapshot;
    const sessionDiagnostics = kicadIpcSessionDiagnostics(snapshot.erc);
    return ok(text, {
      ...(detail === "full" || targeted ? rest : { symbols: snapshot.symbols }),
      scope: snapshot.scope ?? { kind: "current/root-sheet", hierarchyPath: "/", nativePath: null, name: "root" },
      hierarchy: hierarchySummary,
      selection: snapshot.selection,
      revision: snapshot.revision,
      pcbRevision: snapshot.pcbRevision,
      sessionDiagnostics,
    });
  },
});

export const v2InspectTools = [fabplane_status, project_status, pcb_inspect, schematic_inspect] as const;
void exists;
