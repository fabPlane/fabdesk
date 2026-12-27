import { inspectSheetInterface, sheetInterfaceSelector } from "../sheet-interface";
import { firmwareReport } from "./firmware";
import {captureDesignRevisionFromDirectory} from "@fabdesk/board-diff";
import { loadIntent } from "./intent";
/**
 * Fabdesk v2 inspection tools: `project_status`, `pcb_inspect`, and `schematic_inspect`.
 * Direct-engine, bounded outputs, flat typed schemas, zero v1 workflow ceremony.
 */
import { inspectProbeAccess, probeTargets } from "./probe-access";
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
import { assertValidKicadPcbSexpr, boardFileRows, boardLayerId, boardLayerName, FILE_READER_UNAVAILABLE, type BoardFileRows } from "../board-file-rows";
import { PROJECT_FILES, exists, jailPath, readJsonOrNull } from "../fs";
import { listInterruptedDurableJobs } from "../durable";
import { inspectExternalKicadLocks } from "../kicad-locks";
import { inspectProjectWriterLock } from "../mutation-kernel";
import { routerCapabilities } from "../routers/runtime";
import { readProjectBom } from "../project-bom";
import { defineTool, ToolError, type ToolContext, type ToolHandler } from "../registry";
import { copperBoard, quality, qualityText, referenceFacts } from "../routing-quality";
import { inspectSavedSchematicOffline } from "../saved-schematic";
import type { DesignRow, DesignSelect, DesignStatus, DrcReport } from "../services";
import { compactTaskComparison, compareTaskCheckpoint, taskCheckpointText } from "../task-checkpoints";
import { compactHierarchy, inspectSavedHierarchy, ok, p, requireSchematic, table } from "../tools/common";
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

export { assertValidKicadPcbSexpr };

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

export async function engineeringStatus(ctx: ToolContext) {
  const [kicadResolution, designStatus] = await Promise.all([
    ctx.services.kicad.resolveCliDetailed
      ? ctx.services.kicad.resolveCliDetailed(ctx.signal).catch(() => null)
      : ctx.services.kicad.resolveCli(ctx.signal).then(
          (cli) =>
            cli
              ? {
                  state: "ready" as const,
                  cli,
                  source: null,
                  bridgeCompatible: false,
                  capabilities: {
                    drc: true,
                    erc: true,
                    render: true,
                    export: true,
                    bridgeApi: false,
                  },
                }
              : {
                  state: "missing" as const,
                  cli: null,
                  source: null,
                  bridgeCompatible: false,
                  capabilities: { drc: false, erc: false, render: false, export: false, bridgeApi: false },
                },
          () => null,
        ),
    ctx.services.design.status().catch((error): DesignStatus => ({
      url: "",
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    })),
  ]);

  const kicadSetupCommand = "kicad-cli version";
  const manualSetup = {
    configure: "Set KICAD_CLI to the absolute path of your installed kicad-cli or choose it in Settings. Fix or clear any broken override first.",
    verify: "Run kicad-cli version, reconnect the MCP client and call fabplane_status. Check the reported executable path and per-command capabilities.",
    bridge: "Live board operations require a FabPlane-compatible KiCad 10.99+ build. Check kicad-cli api-server --help.",
    exports: "Use zoneCheckedExports to check which PCB export commands support --check-zones. File format compatibility still depends on the design.",
  };
  const cli = kicadResolution?.cli ?? null;
  const kicadCli =
    kicadResolution?.state === "failed" && kicadResolution.override
      ? {
          state: "failed" as const,
          bridgeCompatible: false,
          source: "override" as const,
          override: kicadResolution.override,
          action: "fix_or_clear_override",
        }
      : cli
        ? {
            state: "ready" as const,
            version: cli.version,
            path: cli.path,
            ...(kicadResolution?.source ? { source: kicadResolution.source } : {}),
            bridgeCompatible: Boolean(kicadResolution?.bridgeCompatible),
            ...(kicadResolution?.capabilities ? { capabilities: kicadResolution.capabilities } : {}),
            ...(!kicadResolution?.bridgeCompatible
              ? {
                  bridgeNote: `KiCad ${cli.version} supports matching CLI checks, but native PCB bridge workflows require the fabPlane KiCad 10.99+ build with api-server support`,
                  setupCommand: kicadSetupCommand,
                }
              : {}),
          }
        : {
            state: "missing" as const,
            bridgeCompatible: false,
            action: "configure_or_install",
            setupCommand: kicadSetupCommand,
          };

  const startable = ctx.services.runtimeMode === "standalone" && !designStatus.url &&
    Boolean(kicadResolution?.capabilities.bridgeApi);
  const pcbBridge = designStatus.ok && designStatus.kicadCliExists !== false
    ? { state: "ready" as const, url: designStatus.url }
    : {
        state: "stopped" as const,
        ...("reason" in designStatus && designStatus.reason ? { reason: designStatus.reason } : {}),
        startable,
        action: startable ? "start_on_demand" : "start_bridge_or_fabdesk",
      };

  const routers = routerCapabilities(ctx.services.routers?.list?.().routers ?? [], designStatus, startable);
  return { cli, kicadCli: { ...kicadCli, manualSetup }, designStatus, pcbBridge, routers };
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
    const { cli, kicadCli, designStatus, pcbBridge, routers } = await engineeringStatus(ctx);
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
        savedSchematic: { state: "ready" as const },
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
      `KiCad CLI: ${kicadCli.state}${cli ? ` (${cli.version})` : "override" in kicadCli && kicadCli.override ? ` (${kicadCli.override.name}: ${kicadCli.override.reason})` : ""}`,
      ...(!cli ? [kicadCli.manualSetup.configure, kicadCli.manualSetup.verify] : []),
      `PCB bridge: ${pcbBridge.state}${pcbBridge.state === "ready" ? ` (${designStatus.url})` : pcbBridge.startable ? " (starts on demand)" : ""}`,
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
  scope: "global",
  toolset: "core",
  title: "Project, KiCad, and router status",
  description:
    "Inspect project files (with SHA-256 hashes), KiCad CLI version, PCB bridge readiness, installed/bundled routers (freerouting, fab_router, krt, tracemaker), latest DRC summary, and baseline checkpoint comparison. Works without a selected project to list available projects or answer help queries.",
  inputSchema: {
    help: z.string().trim().min(1).max(120).optional().describe("PCB keywords, tool or tool.field, e.g. board_check.mating."),
    project: z
      .string()
      .min(1)
      .optional()
      .describe("Optional project selector (id, name, or path). Omit to inspect the active project or discover available projects."),
  },
  annotations: READ_ONLY,
  handler: async ({ help, project: projectArg }, ctx) => {
    if (help) {
      const v2 = await import("./index");
      const { isToolAllowedInMode } = await import("../access-policy");
      const enabledDomains = new Set(ctx.session?.enabledDomains ? ctx.session.enabledDomains() : ["core"]);
      const defs = [
        ...v2.V2_CORE_TOOLS,
        ...(enabledDomains.has("cad") ? v2.V2_CAD_TOOLS : []),
        ...(enabledDomains.has("sim") ? v2.V2_SIM_TOOLS : []),
        ...(enabledDomains.has("comments") ? v2.V2_COMMENTS_TOOLS : []),
        ...(enabledDomains.has("connections") ? v2.V2_CONNECTIONS_TOOLS : []),
        ...(enabledDomains.has("shopping") ? v2.V2_SHOPPING_TOOLS : []),
      ].filter((t) => isToolAllowedInMode(t, ctx.accessMode ?? "edit"));
      return ok(toolHelp(help, defs));
    }
    let project = ctx.project;
    if (projectArg) {
      if (ctx.project && (ctx.accessMode === "review" || ctx.services.runtimeMode === "standalone")) {
        const matchesBound = [ctx.project.id, ctx.project.name, ctx.project.dir, ctx.project.reviewSource].includes(projectArg);
        if (!matchesBound) {
          throw new ToolError("Use the currently selected project. Check fabplane_status.", "precondition");
        }
      } else {
        const resolved = await ctx.services.projects.resolve(projectArg);
        if (!resolved) {
          throw new ToolError(
            `Project "${projectArg}" was not found. Call project_status({}) without arguments to list available projects.`,
            "not_found",
          );
        }
        project = resolved;
      }
    }
    if (!project) {
      const [available, { cli, kicadCli, designStatus, pcbBridge, routers }] = await Promise.all([
        ctx.services.projects.list().catch(() => []),
        engineeringStatus(ctx),
      ]);
      const routerSummary = Object.entries(routers)
        .filter(([id]) => id !== "atlc")
        .map(([id, info]) => {
          const stateLabel = info.ok
            ? `ready (${info.installState && info.installState !== "not_installed" ? info.installState : "bundled"})`
            : (info.state ?? "unavailable");
          return `${id}=${stateLabel}`;
        })
        .join(", ");
      const projectRows = available.map((item) => ({
        id: item.id,
        name: item.name,
        dir: item.reviewSource ?? item.dir,
      }));
      const nextStep =
        projectRows.length === 0
          ? "No local projects found. Create a new project before editing."
          : projectRows.length === 1
            ? `One local project found: "${projectRows[0]!.name}" (${projectRows[0]!.id}). Pass project="${projectRows[0]!.id}" or its path to inspect or edit it, or create a new project.`
            : `Multiple local projects found (${projectRows.length}). Ask the user which project to target or create a new one; pass project="<id|name|path>" explicitly instead of guessing.`;
      const lines = [
        "Project: none selected",
        nextStep,
        ...(projectRows.length
          ? [
              "Available projects:",
              ...projectRows.map((row) => `  - ${row.name} (${row.id}) at ${row.dir}`),
            ]
          : []),
        `KiCad CLI: ${cli ? `${cli.version} (${cli.path})` : "unavailable"}`,
        `PCB bridge: ${pcbBridge.state} (${pcbBridge.state === "ready" ? pcbBridge.url : pcbBridge.startable ? "starts on demand" : designStatus.reason ?? "not running"})`,
        `Routers: ${routerSummary}`,
      ];
      return ok(lines.join("\n"), {
        project: null,
        projects: projectRows,
        kicadCli: cli ? { version: cli.version, path: cli.path } : null,
        capabilities: { kicadCli, pcbBridge, routers },
        bridge: designStatus,
        routers,
      });
    }
    const manifest = project.manifest();
    let intent: Awaited<ReturnType<typeof loadIntent>> = null;
    let intentError: string | null = null;
    try {
      intent = await loadIntent(project.dir, p(project, PROJECT_FILES.boardPcb));
    } catch (error) {
      intentError = error instanceof Error ? error.message : String(error);
    }
    const [pcb, sch, pro, netlist, { cli, kicadCli, designStatus, pcbBridge, routers }] = await Promise.all([
      fileMeta(p(project, PROJECT_FILES.boardPcb)),
      fileMeta(p(project, PROJECT_FILES.boardSch)),
      fileMeta(p(project, PROJECT_FILES.boardPro)),
      fileMeta(p(project, PROJECT_FILES.netlistJson)),
      engineeringStatus(ctx),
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

    const files = {
      "board.kicad_pcb": pcb,
      "board.kicad_sch": sch,
      "board.kicad_pro": pro,
      "circuit.netlist.json": netlist,
    };

    const routerSummary = Object.entries(routers)
      .filter(([id]) => id !== "atlc")
      .map(([id, info]) => {
        const stateLabel = info.ok
          ? `ready (${info.installState && info.installState !== "not_installed" ? info.installState : "bundled"})`
          : (info.state ?? "unavailable");
        return `${id}=${stateLabel}`;
      })
      .join(", ");

    const [writerLock, externalKicadLocks, interruptedJobs, unsavedDocuments] = await Promise.all([
      inspectProjectWriterLock(project.reviewSource ?? project.dir).catch(() => null),
      inspectExternalKicadLocks(project.reviewSource ?? project.dir).catch(() => []),
      listInterruptedDurableJobs(project.reviewSource ?? project.dir, project.workspaceDir).catch(() => []),
      ctx.services.design?.unsavedDocuments
        ? ctx.services.design.unsavedDocuments(project.dir).catch(() => ["unknown_live_session_state"])
        : Promise.resolve([] as string[]),
    ]);

    const designRevision = (await captureDesignRevisionFromDirectory(project.dir)).revisionId;
    const lines = [
      `Saved revision: ${designRevision}. Unsaved changes in external KiCad editors are unavailable.`,
      `Project "${project.name}" (${project.id}) at ${project.reviewSource ?? project.dir}`,
      `Board: ${manifest.board.layers !== undefined ? `${manifest.board.layers} copper layer(s)` : "copper layers not fixed"}${manifest.board.widthMm ? `, ${manifest.board.widthMm}x${manifest.board.heightMm ?? "?"} mm` : ""}`,
      `Files: ${Object.entries(files)
        .map(([name, info]) => `${name}=${info.exists ? info.sha256!.slice(0, 8) : "absent"}`)
        .join(", ")}`,
      `KiCad CLI: ${cli ? `${cli.version} (${cli.path})` : "unavailable"}`,
      `PCB bridge: ${pcbBridge.state} (${pcbBridge.state === "ready" ? pcbBridge.url : pcbBridge.startable ? "starts on demand" : designStatus.reason ?? "not running"})`,
      `Routers: ${routerSummary}`,
      ...(writerLock?.locked
        ? [
            `Active writer: ${writerLock.owner ? `${writerLock.owner.operation} (${writerLock.owner.runtimeMode ?? "writer"} pid ${writerLock.owner.pid})` : "locked by another process"}`,
          ]
        : []),
      ...(externalKicadLocks.length
        ? [
            "Close KiCad, verify ownership of any remaining locks, then inspect the saved revision again before retrying.",
            `External KiCad locks: ${externalKicadLocks.map((l) => `${l.path} (${l.state}${l.pid ? `, pid ${l.pid}` : ""})`).join(", ")}`,
          ]
        : []),
      ...(unsavedDocuments.length
        ? [`Unsaved live edits: ${unsavedDocuments.join(", ")}`]
        : []),
      ...(interruptedJobs.length
        ? [
            `Interrupted jobs: ${interruptedJobs.map((j) => `${j.jobId} (${j.tool})`).join(", ")} — inspect via job_control before retrying`,
          ]
        : []),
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
      designRevision,
      board: manifest.board,
      files,
      kicadCli: cli ? { version: cli.version, path: cli.path } : null,
      capabilities: { kicadCli, pcbBridge, routers },
      bridge: designStatus,
      routers,
      ...(writerLock?.locked ? { activeWriter: writerLock.owner ?? { locked: true } } : {}),
      ...(externalKicadLocks.length ? { externalKicadLocks } : {}),
      ...(unsavedDocuments.length ? { unsavedDocuments } : {}),
      ...(interruptedJobs.length ? { interruptedJobs } : {}),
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

function scopedBoardInspection<I extends z.ZodRawShape>(inspect: ToolHandler<I>): ToolHandler<I> {
  return (args, ctx) => {
    const design = ctx.services.design;
    const read = () => inspect(args, ctx);
    if ("probeAccess" in args && args.probeAccess) return read();
    return design.withBoardInspection?.(ctx.requireProject().dir, read) ?? read();
  };
}

export const pcb_inspect = defineTool({
  name: "pcb_inspect",
  boardScoped: true,
  toolset: "core",
  title: "Inspect PCB geometry, nets, outline, rules, and routing quality",
  description:
    "Inspect bounded facts from the saved PCB by kind, reference, net, layer, region, or point/radius. Components include padBbox and courtyardBbox in board mm when available from the saved board or live bridge. Supports outline (exact bounds + edgeIds for pcb_outline), routing_quality (per-net widths, lengths, vias, diff pairs), islandsOfNet (copper connectivity islands), includeRules (.kicad_pro design rules & netclasses), and mechanical (3D model bounds/coverage). Use probeAccess alone for a saved-pad nominal mask opening screen.",
  inputSchema: {
    probeAccess: probeTargets.optional(),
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
  handler: scopedBoardInspection(async (
    { probeAccess, kinds, references, nets, layers, region, near, islandsOfNet, includeRules, mechanical, pcb, limitPerKind },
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
    if (probeAccess) {
      if (kinds || references || nets || layers || region || near || islandsOfNet || includeRules || mechanical)
        throw new ToolError("Use probeAccess separately from other inspection queries.", "invalid_args");
      return inspectProbeAccess(project.dir, boardRel, probeAccess);
    }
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
    let liveMatchesSaved = true;
    const runQuery = async (kind: Exclude<DesignSelect, "outline">): Promise<DesignRow[] | null> => {
      if (!fallback.reader) {
        try {
          const liveRows = await ctx.services.design.query(project.dir, kind);
          liveQuerySucceeded = true;
          // Empty queries carry no revision evidence. One unverified query makes the
          // combined live result unverified, even if other rows match the saved file.
          liveMatchesSaved &&= liveRows.length > 0 && liveRows.every(row => row["boardRevision"] === revision);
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
        !b && (fallback.reader || (bg.length === 0 && queryKinds.length === 0 && !islandsOfNet?.length && !refSet)) && isValidKicadPcbSexpr(boardText)
          ? (() => {
              try {
                return parseBoard(boardText).outline;
              } catch {
                return null;
              }
            })()
          : null;
      // An outline-only query with no live geometry can be answered entirely from disk.
      if (parsedOutline && !fallback.reader) fallback.reader = buildFileReader("No live outline geometry returned");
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
      const provenanceNote = liveQuerySucceeded && !fallback.reader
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
          if ((await fileMeta(boardPath)).sha256 !== revision)
            throw new ToolError("PCB changed during mechanical inspection. Retry.", "precondition");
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
    // A saved hash identifies source bytes only. Never use it as a revision for unverified live rows.

    const equivalent = effectiveReader === "file" || liveMatchesSaved;
    if (!equivalent) sections[0] = `PCB (${boardRel}): live bridge results, revision unverified. Saved file SHA-256: ${revision}.`;
    return ok(sections.join("\n\n"), {
      pcb: boardRel,
      revision: equivalent ? revision : null,
      savedRevision: revision,
      provenance: {
        source: effectiveReader, savedRevisionConfirmed: equivalent,
        ...(routingQualityData ? { routingQuality: { source: "file", revision } } : {}),
        ...(rulesSummary ? { designRules: { source: "file", boardRevision: revision } } : {}),
        ...(mechanicalReport ? { mechanical: { source: "file", revision } } : {}),
      },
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
  }),
});

export const schematic_inspect = defineTool({
  name: "schematic_inspect",
  boardScoped: true,
  toolset: "core",
  title: "Inspect native schematic",
  description:
    "Inspect the saved KiCad schematic hierarchy (detail=summary) or bounded live sheet objects (detail=authoring|full, or filtered by references/netNames/objectIds). Use traces to follow a pin to a supply or signal through series R/L/FB components. In managed edit mode only, use sheetInterface alone with a saved symbolInstancePath for a revision-bound sheet pin and hierarchical label manifest. Pin coordinates are absolute sheet millimetres.",
  inputSchema: {
    sheetInterface: sheetInterfaceSelector.optional(),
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
    { sheetInterface, firmwareMcu, traces, detail, sheet, references, netNames, objectIds, kinds, expand, limit, sheetOffset, sheetLimit },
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

    if (sheetInterface) {
      if (ctx.accessMode !== "edit" || project.externalKicad || project.reviewSource) {
        throw new ToolError(
          "sheetInterface requires a managed project in edit mode. Review copies cannot prove original file ownership.",
          "precondition",
        );
      }
      if (ctx.board || sheet || targeted || detail !== "summary" || firmwareMcu || traces || expand !== "none" || limit || sheetOffset) {
        throw new ToolError("Use sheetInterface alone on a standalone saved schematic.", "invalid_args");
      }
      const manifest = await inspectSheetInterface(project.dir, await requireSchematic(project), sheetInterface);
      const lines = manifest.entries.map(({ parentPin, childLabel, status, childPins }) => {
        const pins = childPins?.map(p => p.reference + "." + p.number).join(", ") ?? "unknown";
        return `${parentPin?.name ?? childLabel?.name} (${parentPin?.direction ?? "unknown"}) — ${status}, pins ${pins}`;
      });
      return ok(
        `Saved sheet interface ${manifest.symbolInstancePath} at ${manifest.revisionId}. Child pin evidence is partial.\n` +
          lines.join("\n"),
        manifest,
      );
    }

    const cli = await ctx.services.kicad.resolveCli(ctx.signal).catch(() => null);
    if (!cli) {
      if (firmwareMcu || traces) {
        throw new ToolError(
          `${firmwareMcu ? "firmwareMcu" : "traces"} requires kicad-cli to export the native KiCad XML netlist.`,
          "unavailable",
          { capability: "kicadCli" },
        );
      }
      const rootSchematic = await requireSchematic(project);
      const projectFilePath = p(project, PROJECT_FILES.boardPro);
      const offline = await inspectSavedSchematicOffline({
        projectDir: project.dir,
        rootSchematic,
        ...((await exists(projectFilePath)) ? { projectFile: projectFilePath } : {}),
        ownedFilesOnly: Boolean(ctx.board),
      });
      if (offline.sheets.length === 0 && offline.issues.length > 0) {
        const first = offline.issues[0]!;
        throw new ToolError(
          `Invalid or unreadable root schematic "${first.path}": ${first.detail}`,
          first.kind === "parse" ? "invalid_args" : "precondition",
          { schematic: first.path, issues: offline.issues },
        );
      }
      if (ctx.board) await ctx.runInScope!(async () => {});
      const hierarchySummary = compactHierarchy(offline as unknown as Parameters<typeof compactHierarchy>[0], sheetOffset, cappedSheetLimit);
      const effectiveLimit = Math.min(limit ?? (targeted ? 500 : 200), 2000);
      const refFilter = references.length ? new Set(references.map((r) => r.toLowerCase())) : null;
      const netFilter = netNames.length ? new Set(netNames.map((n) => n.toLowerCase())) : null;

      const unavailable: Record<string, string> = {
        full_netlist:
          "kicad-cli is not installed; full hierarchical netlist resolution, bus/sheet-pin connectivity, and ERC are unavailable offline.",
      };

      const unresolvedNotes: string[] = [];
      if (offline.unresolved.hierarchy.length) {
        unresolvedNotes.push(`Unresolved hierarchy: ${offline.unresolved.hierarchy.join("; ")}`);
      }
      if (offline.unresolved.missingLibraries.length) {
        unresolvedNotes.push(`Missing cached lib_symbols: ${offline.unresolved.missingLibraries.join(", ")}`);
      }
      if (offline.unresolved.duplicateReferences.length) {
        unresolvedNotes.push(`Duplicate references: ${offline.unresolved.duplicateReferences.join(", ")}`);
      }
      if (offline.unresolved.unannotatedReferences.length) {
        unresolvedNotes.push(`Unannotated references: ${offline.unresolved.unannotatedReferences.join(", ")}`);
      }

      if (detail === "summary" && !targeted && !sheet) {
        const shownComponents = offline.components.slice(0, effectiveLimit);
        const shownNets = offline.nets.slice(0, effectiveLimit);
        const lines = [
          `Saved schematic hierarchy (offline file reader, PARTIAL — not a complete circuit, rev ${offline.aggregateRevision.slice(0, 12)}): ${offline.counts.components} component(s), ${offline.counts.nets} observed net label(s), ${offline.counts.sheets} sheet(s).`,
          `Hierarchy files resolved: ${offline.hierarchyResolved ? "yes" : "no (incomplete)"}.`,
          ...unresolvedNotes,
          ...(shownComponents.length
            ? [
                table(
                  shownComponents.map((c) => ({
                    ref: c.ref,
                    value: c.value,
                    symbol: c.libId,
                    footprint: c.footprint,
                    sheet: c.sheet,
                    ...(c.dnp ? { dnp: "yes" } : {}),
                  })),
                ),
              ]
            : ["No placed non-power components found."]),
        ];
        return ok(lines.join("\n\n"), {
          reader: "file" as const,
          scope: "saved-schematic-partial" as const,
          complete: false as const,
          hierarchyResolved: offline.hierarchyResolved,
          hierarchy: hierarchySummary,
          components: {
            total: offline.components.length,
            returned: shownComponents.length,
            truncated: offline.components.length > shownComponents.length,
            rows: shownComponents,
          },
          nets: {
            total: offline.nets.length,
            returned: shownNets.length,
            truncated: offline.nets.length > shownNets.length,
            rows: shownNets,
          },
          unresolved: offline.unresolved,
          unavailable,
        });
      }

      // Sheet-level or filtered offline inspection
      const matchedSheet = sheet
        ? offline.sheetObjects.find(
            (s) =>
              s.hierarchyPath === sheet ||
              s.nativePath === sheet ||
              s.name === sheet ||
              s.hierarchyPath.replace(/\/$/, "") === sheet.replace(/\/$/, ""),
          )
        : offline.sheetObjects[0];
      if (!matchedSheet) {
        const available = offline.sheetObjects
          .slice(0, 15)
          .map((s) => `${s.hierarchyPath} (${s.name}) [${s.nativePath}]`)
          .join(", ");
        throw new ToolError(
          `Sheet "${sheet}" not found in saved schematic hierarchy. Available sheets: ${available || "(none)"}.`,
          "invalid_args",
          { sheet },
        );
      }

      unavailable["live_sheet_ipc"] =
        "Live schematic IPC objects and session ERC are unavailable offline; returning parsed objects from saved .kicad_sch files.";

      const wantKind = new Set(kinds);
      const filteredSymbols = matchedSheet.symbols
        .filter((sym) => !refFilter || refFilter.has(sym.reference.toLowerCase()))
        .slice(0, effectiveLimit);
      const filteredNets = offline.nets
        .filter((net) => {
          if (sheet && !net.sheets.includes(matchedSheet.hierarchyPath)) return false;
          if (netFilter && !netFilter.has(net.name.toLowerCase())) return false;
          return true;
        })
        .slice(0, effectiveLimit);
      const includeDetails = detail === "full" || targeted;

      const textLines = [
        `Sheet ${matchedSheet.hierarchyPath} (${matchedSheet.nativePath}, offline file reader, PARTIAL, rev ${matchedSheet.sha256.slice(0, 12)}): ${matchedSheet.symbols.length} symbols, ${matchedSheet.wires.length} wires, ${matchedSheet.localLabels.length} local/${matchedSheet.globalLabels.length} global/${matchedSheet.hierarchicalLabels.length} hierarchical labels.`,
        ...unresolvedNotes,
        ...(filteredSymbols.length
          ? [
              table(
                filteredSymbols.map((s) => ({
                  ref: s.reference,
                  value: s.value,
                  symbol: s.libId,
                  footprint: s.footprint,
                  at: `${s.position.x},${s.position.y}`,
                })),
              ),
            ]
          : ["No matching symbols."]),
      ];

      return ok(textLines.join("\n\n"), {
        reader: "file" as const,
        scope: "saved-schematic-partial" as const,
        complete: false as const,
        hierarchyResolved: offline.hierarchyResolved,
        sheet: {
          hierarchyPath: matchedSheet.hierarchyPath,
          nativePath: matchedSheet.nativePath,
          name: matchedSheet.name,
        },
        revision: matchedSheet.sha256,
        hierarchy: hierarchySummary,
        ...(wantKind.has("symbols") || wantKind.has("pins") ? { symbols: filteredSymbols } : {}),
        ...(includeDetails && wantKind.has("wires") ? { wires: matchedSheet.wires.slice(0, effectiveLimit) } : {}),
        ...(includeDetails && wantKind.has("labels")
          ? {
              localLabels: matchedSheet.localLabels.slice(0, effectiveLimit),
              globalLabels: matchedSheet.globalLabels.slice(0, effectiveLimit),
              hierarchicalLabels: matchedSheet.hierarchicalLabels.slice(0, effectiveLimit),
            }
          : {}),
        ...(includeDetails && wantKind.has("junctions")
          ? { junctions: matchedSheet.junctions.slice(0, effectiveLimit) }
          : {}),
        ...(includeDetails && wantKind.has("noConnects")
          ? { noConnects: matchedSheet.noConnects.slice(0, effectiveLimit) }
          : {}),
        ...(includeDetails && wantKind.has("texts") ? { texts: matchedSheet.texts.slice(0, effectiveLimit) } : {}),
        nets: filteredNets,
        unresolved: offline.unresolved,
        unavailable,
      });
    }

    const hierarchy = await inspectSavedHierarchy(ctx, project, cli, {ownedFilesOnly: !!traces || !!firmwareMcu});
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

export const bom_extract = defineTool({
  name: "bom_extract",
  toolset: "core",
  title: "Extract read-only project BOM or board inventory",
  description:
    "Read-only BOM extraction backed by the project BOM model. Uses native KiCad schematic BOM when kicad-cli is available, offline saved .kicad_sch parsing when kicad-cli is absent, saved netlist when no schematic exists, or clearly scoped board-inventory when only a .kicad_pcb is present (never promoted to a purchasing BOM). Preserves assembly manifest multipliers, repeat sheet instances, DNP exclusions, and off-board parts. Never writes files.",
  inputSchema: {
    includeDnp: z
      .boolean()
      .default(false)
      .describe("Include DNP / exclude_from_bom items in the returned `excluded.items` list (omitted from fitted quantities)."),
    variant: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .optional()
      .describe("Named KiCad variant declared in board.kicad_pro (requires kicad-cli)."),
    pcb: z
      .string()
      .min(1)
      .optional()
      .describe("Project-relative .kicad_pcb path for single-board PCB footprint inventory."),
  },
  annotations: READ_ONLY,
  handler: async ({ includeDnp, variant, pcb }, ctx) => {
    const result = await readProjectBom(ctx, {
      includeDnp,
      ...(variant ? { variant } : {}),
      ...(pcb ? { pcb } : {}),
    });

    const scopeLabel =
      result.bomKind === "board-inventory"
        ? "BOARD INVENTORY ONLY (PCB footprints; not a purchasing BOM)"
        : result.bomKind === "assembly-bom"
          ? "Complete native project BOM"
          : "Partial project BOM (review coverage before purchasing)";

    const coverageSummary = result.coverage
      .map(
        (c) =>
          `${c.name}: ${c.status} (x${c.multiplier}, ${c.componentCount} parts)${c.reason ? ` — ${c.reason}` : ""}`,
      )
      .join("\n");

    const lines = [
      `${scopeLabel} [${result.reader}, rev ${result.revision.slice(0, 12)}]: ${result.lines.length} line(s), ${result.excluded.count} excluded/DNP.`,
      `Purchasing ready: ${result.purchasingReady ? "yes" : "no"} | Cart sync allowed: ${result.cartSyncAllowed ? "yes" : "no"}`,
      ...(coverageSummary ? [`Coverage:\n${coverageSummary}`] : []),
      ...(result.issues.length ? [`Issues:\n- ${result.issues.join("\n- ")}`] : []),
      ...(result.lines.length
        ? [
            table(
              result.lines.map((l) => ({
                source: l.source,
                refs: l.refs.join(", "),
                qty: l.qty,
                name: l.name,
                footprint: l.footprint ?? "",
                mpn: l.mpn ?? "",
              })),
            ),
          ]
        : ["No BOM lines extracted."]),
    ];

    return ok(lines.join("\n\n"), result);
  },
});

export const v2InspectTools = [fabplane_status, project_status, pcb_inspect, schematic_inspect, bom_extract] as const;
void exists;
