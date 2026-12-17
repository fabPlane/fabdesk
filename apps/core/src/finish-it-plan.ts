/**
 * Pure planner for Finish it: inspect a project directory, decide remaining milestones,
 * write the autonomous agent prompt, and map MCP tools onto those milestones.
 */
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  FINISH_IT_MILESTONE_LABELS,
  FINISH_IT_MILESTONES,
  NetlistFile,
  type FinishItMilestone,
  type FinishItMilestoneId,
  type FinishItMilestoneState,
} from "@fabdesk/protocol";
import { jailPath, loadBoardIntent, baselineRecovery, acceptanceSatisfied, readAcceptanceState, readDoneMode, readReviewGate, type AcceptanceState, type DoneMode, type ReviewGate } from "@fabdesk/tools";

export type FinishItSnapshot = {
  hasNetlist: boolean;
  netlistComponents: number;
  hasBoard: boolean;
  hasSchematic: boolean;
  routed: boolean;
  routeOpen: number | null;
  intentIssue?: string;
  drcErrors: number | null;
  drcUnconnected: number | null;
  ercErrors: number | null;
  spiceOk: boolean | null;
  /**
   * The board's own definition of done (A1-A9) when the board workflow is in use on this project; absent
   * otherwise, and the DRC/ERC counts alone decide.
   */
  acceptance?: AcceptanceState;
  /** Strict, or "no new failure" for a board that came in already failing checks (set when the run starts). */
  doneMode?: DoneMode;
  /** The board workflow's review gate for the saved board (present when the board workflow is in use). */
  review?: ReviewGate;
};

export type FinishItRouteHint = {
  status: string;
  open: number | null;
  /** Only completed+applied routes count; manual/stale/failed candidates do not. */
  applied?: boolean;
  /** sha256 of the PCB after apply; must match the live board when set. */
  pcbRevision?: string | null;
};

const ROUTED_STATUSES = new Set(["completed", "done"]);

async function readJson(path: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return null;
  }
}

async function mtimeMs(path: string): Promise<number | null> {
  const info = await stat(path).catch(() => null);
  return info?.mtimeMs ?? null;
}

async function newestMtime(paths: string[]): Promise<number | null> {
  let max: number | null = null;
  for (const path of paths) {
    const t = await mtimeMs(path);
    if (t !== null && (max === null || t > max)) max = t;
  }
  return max;
}

function laterOf(...times: Array<number | null>): number | null {
  let max: number | null = null;
  for (const t of times) {
    if (t !== null && (max === null || t > max)) max = t;
  }
  return max;
}

async function schematicPaths(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((name) => name.endsWith(".kicad_sch")).map((name) => join(dir, name));
}

/** Ignore a report that is older than the board it describes. */
async function readFreshJson(path: string, sourceMtime: number | null): Promise<unknown | null> {
  const raw = await readJson(path);
  if (raw === null) return null;
  if (sourceMtime === null) return raw;
  const reportMtime = await mtimeMs(path);
  if (reportMtime === null || reportMtime < sourceMtime) return null;
  return raw;
}

function countsOf(value: unknown): { errors?: number; unconnected?: number } | null {
  if (!value || typeof value !== "object") return null;
  const counts = (value as { counts?: unknown }).counts;
  if (!counts || typeof counts !== "object") return null;
  const rec = counts as { errors?: unknown; unconnected?: unknown };
  return {
    ...(typeof rec.errors === "number" ? { errors: rec.errors } : {}),
    ...(typeof rec.unconnected === "number" ? { unconnected: rec.unconnected } : {}),
  };
}

function spicePassed(value: unknown): boolean | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as { ok?: unknown; error?: unknown };
  if (rec.ok === true) return true;
  if (rec.ok === false || typeof rec.error === "string") return false;
  return null;
}

function routeFilePassed(value: unknown): { routed: boolean; open: number | null } | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as {
    ok?: unknown;
    open?: unknown;
    status?: unknown;
    application?: { state?: unknown };
    applied?: unknown;
  };
  const open = typeof rec.open === "number" ? rec.open : null;
  if (rec.application && rec.application.state !== "applied") return { routed: false, open };
  if (rec.applied === false) return { routed: false, open };
  if (rec.ok === true || ROUTED_STATUSES.has(String(rec.status ?? "")))
    return { routed: open === null || open === 0, open };
  if (rec.ok === false) return { routed: false, open };
  return null;
}

async function currentCamInputs(dir: string, inputs?: Record<string, string>): Promise<boolean> {
  if (!inputs || !Object.keys(inputs).length) return false;
  let bytes = 0;
  try {
    for (const [name, hash] of Object.entries(inputs)) {
      const path = await jailPath(dir, name);
      const info = await lstat(path);
      if (!info.isFile() || (bytes += info.size) > 16 * 1024 * 1024) return false;
      if (createHash("sha256").update(await readFile(path)).digest("hex") !== hash) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function inspectProject(
  dir: string,
  extras: { lastRoute?: FinishItRouteHint | null; boardChecks?: boolean } = {},
): Promise<FinishItSnapshot> {
  const netlistRaw = await readJson(join(dir, "circuit.netlist.json"));
  const parsed = netlistRaw === null ? null : NetlistFile.safeParse(netlistRaw);
  const netlist = parsed?.success ? parsed.data : null;

  const boardPath = join(dir, "board.kicad_pcb");
  const netlistPath = join(dir, "circuit.netlist.json");
  const board = await readFile(boardPath, "utf8").catch(() => null);
  const schematicFiles = await schematicPaths(dir);
  const schematic = schematicFiles.length > 0;
  const boardMtime = board ? await mtimeMs(boardPath) : null;
  const netlistMtime = await mtimeMs(netlistPath);
  const schematicMtime = await newestMtime(schematicFiles);
  // Git checkout writes files in index order (`board.kicad_pcb` before
  // `circuit.netlist.json`), so the netlist can be a few ms newer on a
  // finished clone. Treat sub-second / low-second skew as the same generation.
  const CHECKOUT_MTIME_SLACK_MS = 2_000;
  const boardCurrent =
    board !== null &&
    board.length > 0 &&
    (netlistMtime === null ||
      boardMtime === null ||
      boardMtime + CHECKOUT_MTIME_SLACK_MS >= netlistMtime);
  const reportSource = laterOf(boardMtime, netlistMtime);
  const ercSource = laterOf(schematicMtime, boardMtime);
  const boardHash = board !== null ? createHash("sha256").update(board).digest("hex") : null;
  const drcReport = await readFreshJson(join(dir, "reports", "drc.json"), reportSource);
  const drcEvidence = drcReport as {
    pcbRevision?: { sha256?: string };
    schematicParityChecked?: boolean;
    intent?: { sha256?: string; checks?: {status:string}[]; overrides?: { drillProfile?:unknown; railAmps?:unknown } };
    drillScreen?: { status?:string };
    cam?: {
      inputs?: Record<string, string>;
      gaps?: { below?: number | null }[];
      opens?: string[];
      shorts?: string[][];
      missingCount?: number;
    };
  } | null;
  const drcMatchesBoard = drcEvidence?.pcbRevision?.sha256 === boardHash && boardHash !== null;
  let intentIssue: string | undefined;
  try {
    const intent = await loadBoardIntent(dir, boardPath);
    if (intent) {
      const evidence = drcEvidence?.intent;
      if (!drcMatchesBoard || intent.sha256 !== evidence?.sha256 || !Array.isArray(evidence.checks))
        intentIssue = "run board_check for current board and intent";
      else if (evidence.overrides?.drillProfile || evidence.overrides?.railAmps)
        intentIssue = "repeat board_check with saved intent and no temporary overrides";
      else if (evidence.checks.some(c => c.status !== "within"))
        intentIssue = "saved width or skew targets unmet or unchecked";
      else if (intent.data.drillProfile && (!drcEvidence?.drillScreen?.status ||
          ["violations","profile_mismatch","unavailable"].includes(drcEvidence.drillScreen.status) ||
          drcEvidence.cam?.gaps?.some(g => g.below)))
        intentIssue = "review saved manufacturing limits";
      else if (typeof intent.data.drillProfile === "string") {
        // The built-in profiles include hole-to-copper limits. Custom profiles only define drill rules.
        const cam = drcEvidence?.cam;
        if (!cam || !Array.isArray(cam.gaps) || cam.gaps.some(g => g.below == null) ||
            !(await currentCamInputs(dir, cam.inputs)))
          intentIssue = "export fresh CAM and repeat board_check with camDir for saved copper limits";
        else if (cam.opens?.length !== 0 || cam.shorts?.length !== 0 || cam.missingCount !== 0)
          intentIssue = "review CAM connectivity and missing probes";
      }
    }
  } catch {
    intentIssue = "check board.intent.json and rerun board_check";
  }
  // Legacy reports use timestamps; revision-bearing reports must describe this exact PCB.
  const drc = drcEvidence?.pcbRevision?.sha256 && !drcMatchesBoard ? null : countsOf(drcReport);
  const erc = countsOf(await readFreshJson(join(dir, "reports", "erc.json"), ercSource));
  const spice = spicePassed(await readFreshJson(join(dir, "reports", "spice.json"), reportSource));
  const routeFile = routeFilePassed(await readFreshJson(join(dir, "reports", "route.json"), reportSource));

  const lastRoute = extras.lastRoute;
  const routeApplied =
    lastRoute?.applied === true &&
    (lastRoute.pcbRevision == null || lastRoute.pcbRevision === boardHash);
  const routeFromStore =
    lastRoute && ROUTED_STATUSES.has(lastRoute.status) && routeApplied
      ? { routed: lastRoute.open === 0, open: lastRoute.open }
      : null;
  // Cleanup can change the PCB hash after routing. A parity-aware connectivity check
  // on the final revision proves routing without applying the router a second time.
  const connectivityVerified = boardCurrent && drcMatchesBoard &&
    drcEvidence?.schematicParityChecked === true && drc?.errors === 0 && drc.unconnected === 0;
  const routed = connectivityVerified || routeFromStore?.routed === true || routeFile?.routed === true;
  const routeOpen = connectivityVerified ? 0 : routeFromStore?.open ?? routeFile?.open ?? null;

  return {
    hasNetlist: netlist !== null,
    netlistComponents: netlist?.netlist.components.length ?? 0,
    hasBoard: boardCurrent,
    hasSchematic: schematic,
    routed,
    routeOpen,
    ...(intentIssue ? { intentIssue } : {}),
    drcErrors: drc?.errors ?? null,
    drcUnconnected: drc?.unconnected ?? null,
    ercErrors: erc?.errors ?? null,
    spiceOk: spice,
    ...(extras.boardChecks ? { acceptance: await readAcceptanceState(dir), doneMode: await readDoneMode(dir), review: await readReviewGate(dir) } : {}),
  };
}

/**
 * The board has routed copper: a top-level `(segment`, `(arc` or `(via` of the `kicad_pcb` form (footprint graphics are
 * `fp_*` and nested, zones are not routing). Scans s-expression depth, skipping quoted strings; line endings do not matter.
 */
export function boardHasRoutedCopper(pcb: string): boolean {
  let depth = 0;
  for (let i = 0; i < pcb.length; i++) {
    const c = pcb.charCodeAt(i);
    if (c === 34 /* " */) {
      for (i++; i < pcb.length && pcb.charCodeAt(i) !== 34; i++) if (pcb.charCodeAt(i) === 92 /* \ */) i++;
    } else if (c === 40 /* ( */) {
      depth++;
      if (depth === 2 && /^(segment|arc|via)[\s)]/.test(pcb.slice(i + 1, i + 9))) return true;
    } else if (c === 41 /* ) */) depth--;
  }
  return false;
}

/**
 * fabdesk itself produced the board in this project: a successful circuit_build (`reports/build.json`) or a saved
 * pcb_update_from_schematic (`reports/schematic-sync.json`).
 */
export async function fabdeskBuiltBoard(dir: string): Promise<boolean> {
  const build = (await readJson(join(dir, "reports", "build.json"))) as { ok?: unknown } | null;
  const sync = (await readJson(join(dir, "reports", "schematic-sync.json"))) as { saved?: unknown } | null;
  return build?.ok === true || sync?.saved === true;
}

/**
 * The board came in from its owner, so Finish it judges it by no new failure (`initDoneMode`): it already has routed
 * copper and fabdesk did not build it here. A placed but unrouted board (a fabdesk build, or an owner's placement
 * waiting for routing) is judged strictly, so its first board_check's open connections are not forgiven as a baseline.
 */
export async function boardPlacedByOwner(dir: string): Promise<boolean> {
  const pcb = await readFile(join(dir, "board.kicad_pcb"), "utf8").catch(() => null);
  if (pcb === null || !boardHasRoutedCopper(pcb)) return false;
  return !(await fabdeskBuiltBoard(dir));
}

/** OperationRules results are keyed `A1_connectivity`, `A2_drc`, ...: match a check by its code. */
const hasCheck = (list: string[], code: string) => list.some((k) => k === code || k.startsWith(`${code}_`));

export function milestoneDone(id: FinishItMilestoneId, snap: FinishItSnapshot): boolean {
  switch (id) {
    case "schematic":
      return (snap.hasNetlist && snap.netlistComponents > 0) || (snap.hasSchematic && snap.hasBoard);
    case "build":
      return snap.hasBoard;
    case "route": {
      // a measured A1 (connectivity) on this exact board outranks an earlier route report; a board that came in with
      // opens is judged by no new failure (they were there before the work)
      if(snap.acceptance) return snap.acceptance.state === "current" && snap.acceptance.kicad?.unconnected === 0;
      return snap.routed && (snap.routeOpen === null || snap.routeOpen === 0);
    }
    case "review":
      // every finding settled on the saved board; a board change since the last review makes it stale
      return snap.review?.state === "pass";
    case "verify":
      if (snap.intentIssue) return false;
      if(snap.acceptance) return snap.acceptance.state === "current" && snap.acceptance.pass && snap.acceptance.kicad?.errors === 0 && snap.acceptance.kicad?.unconnected === 0;
      return (
        snap.drcErrors === 0 &&
        snap.drcUnconnected === 0 &&
        (snap.hasSchematic ? snap.ercErrors === 0 : true)
      );
  }
}

export function planMilestones(snap: FinishItSnapshot): FinishItMilestone[] {
  // the review milestone exists only where the board workflow can run one
  return FINISH_IT_MILESTONES.filter((id) => id !== "review" || snap.review !== undefined).map((id) => {
    const done = milestoneDone(id, snap);
    const status: FinishItMilestoneState = done ? "skipped" : "pending";
    return {
      id,
      label: FINISH_IT_MILESTONE_LABELS[id],
      status,
      ...(done ? { note: "Already complete" } : {}),
    };
  });
}

/** Everything not yet done or skipped, including a milestone the agent is still working on. */
export function remainingMilestones(milestones: FinishItMilestone[]): FinishItMilestoneId[] {
  return milestones.filter((m) => m.status !== "done" && m.status !== "skipped").map((m) => m.id);
}

export function progressFraction(milestones: FinishItMilestone[]): number {
  if (milestones.length === 0) return 1;
  const done = milestones.filter((m) => m.status === "done" || m.status === "skipped").length;
  return done / milestones.length;
}

export function milestoneForTool(name: string): FinishItMilestoneId | null {
  const bare = name.replace(/^mcp__[^_]+__/, "");
  switch (bare) {
    case "circuit_build":
      return "build";
    case "route_run":
    case "route_status":
    case "route_unroute":
    case "board_route":
    case "board_edit":
      return "route";
    case "board_check":
    case "board_release":
      return "verify";
    case "board_review":
      return "review";
    case "verify_drc":
    case "verify_erc":
    case "verify_gate":
    case "sim_run":
    case "sim_spice_netlist":
      return "verify";
    default:
      return null;
  }
}

export function snapshotNote(id: FinishItMilestoneId, snap: FinishItSnapshot): string {
  switch (id) {
    case "schematic":
      return snap.hasNetlist
        ? `Netlist has ${snap.netlistComponents} component${snap.netlistComponents === 1 ? "" : "s"}`
        : snap.hasSchematic
          ? "Native board.kicad_sch present (no circuit.netlist.json)"
          : "No circuit.netlist.json yet";
    case "build":
      return snap.hasBoard ? "board.kicad_pcb is present" : "Board not built";
    case "route":
      if (snap.routed && (snap.routeOpen === null || snap.routeOpen === 0)) return "Routing closed";
      if (snap.routeOpen !== null) return `${snap.routeOpen} open connection${snap.routeOpen === 1 ? "" : "s"}`;
      return "Not routed";
    case "review": {
      const r = snap.review;
      if (!r || r.state === "none") return "Review not run";
      if (r.state === "pass") return "Review gate passes: every finding settled";
      if (r.state === "stale") return "Review is stale (the design changed since)";
      if (r.state === "errors") return "Review has check errors";
      return `${r.open ?? "?"} finding${r.open === 1 ? "" : "s"} open (${r.mustFix ?? 0} must-fix)`;
    }
    case "verify": {
      const parts: string[] = [];
      parts.push(
        snap.drcErrors === null
          ? "DRC not run"
          : `DRC ${snap.drcErrors} error${snap.drcErrors === 1 ? "" : "s"}`,
      );
      if (snap.intentIssue) parts.push(snap.intentIssue);
      if (snap.drcUnconnected !== null) parts.push(`${snap.drcUnconnected} unconnected`);
      if (snap.hasSchematic)
        parts.push(
          snap.ercErrors === null
            ? "ERC not run"
            : `ERC ${snap.ercErrors} error${snap.ercErrors === 1 ? "" : "s"}`,
        );
      if(snap.acceptance) parts.push(`KiCad measurement ${snap.acceptance.state}${snap.acceptance.kicad?`: ${snap.acceptance.kicad.errors} errors, ${snap.acceptance.kicad.unconnected} unconnected; ${snap.acceptance.newItems?.parity??0} new parity items`:""}`);
      if (snap.spiceOk === true) parts.push("SPICE ok");
      else if (snap.spiceOk === false) parts.push("SPICE failed");
      return parts.join(", ");
    }
  }
}

/** Prompt the existing agent to finish remaining work without asking the user. */
export function finishItPrompt(input: {
  projectName: string;
  snapshot: FinishItSnapshot;
  remaining: FinishItMilestoneId[];
  followUp?: boolean;
}, opts: { boardChecks?: boolean; nonInteractive?: boolean; v2Mode?: boolean } = {}): string {
  const nonInteractive = opts.nonInteractive ?? process.env["FABDESK_NONINTERACTIVE"] === "1";
  const remaining = input.remaining
    .map((id) => `- ${FINISH_IT_MILESTONE_LABELS[id]} (${id})`)
    .join("\n");
  const status = [
    `Netlist: ${input.snapshot.hasNetlist ? `${input.snapshot.netlistComponents} components` : "missing"}`,
    `Board: ${input.snapshot.hasBoard ? "board.kicad_pcb present" : "not built"}`,
    `Schematic: ${input.snapshot.hasSchematic ? "board.kicad_sch present" : "absent"}`,
    `Route: ${snapshotNote("route", input.snapshot)}`,
    `Verify: ${snapshotNote("verify", input.snapshot)}`,
  ].join("\n");
  const header = input.followUp
    ? "Continue the Finish it run. Finish the remaining work without asking about routine steps; if the same blocker is still in the way, ask the user for what clears it (see Rules) instead of repeating the attempt."
    : "Finish it mode: take this partially done fabPlane project all the way to a manufacturable board. Do not ask the user step-by-step questions; ask only when you are blocked on something the user alone can supply. Work autonomously with the fabPlane MCP tools.";
  const steps = [
    "1. schematic — read project_status and preserve sourced requirements in board.intent.json (project_status help=intent). Then author the circuit using schematic_edit (native KiCad) or circuit.netlist.json + circuit_build; search libraries with parts_search and inspect pinouts with part_describe.",
    "2. build — run circuit_build (or pcb_update_from_schematic after schematic_edit), set board bounds with pcb_outline, and place components with pcb_place.",
    "3. route — run board_route (freerouting, fab_router, krt, or tracemaker; supports side-by-side variants and automatic seed-width preservation) until KiCad reports 0 unconnected items. Use pcb_copper for hand copper edits, board_eco for coordinated routed-board ECOs, and job_control for long-running job IDs.",
    "4. verify — run board_check (refilled-zone project-severity KiCad DRC + parity + ERC) until DRC errors, unconnected items, parity issues, and ERC errors are 0. Use board_route action=repair for scoped copper problems. Review the repair report, change strategy on no progress, and rerun board_check including saved intent. For a saved supplier preset, export CAM and pass camDir to board_check even if no deliverables were requested. Re-export after edits. Disclose manual checks. Use render_view to visually inspect layout/silkscreen and board_export when deliverables are requested.",
  ].join("\n");
  return `${header}

Project: ${input.projectName}

Current state:
${status}

Remaining milestones (in order):
${remaining || "- none — confirm verify reports are clean and stop"}

How to finish each milestone:
${steps}
Rules:
- Use the fabPlane MCP tools. Do not invent a parallel workflow.
- Do not wait for another user message. Keep going until the remaining milestones are done or you are blocked by a missing tool/runtime.
${nonInteractive
  ? "- Running non-interactively (no human is attached to answer questions): do not call request_user_input or wait for human replies. Use local files, bundled libraries, and documented engineering judgment, and report any unverified external data clearly in your final summary."
  : "- Blocked on something only the user can supply (a part with no library symbol or footprint, a missing datasheet or pinout, a choice between design approaches, a layer count or stackup the design needs but the project does not have): do not end the turn with a report. Ask one question with request_user_input, naming what is missing and offering the ways forward as options (for example: provide the datasheet or reference design, use an available alternative you name, change the constraint), then wait for the answer and continue. The answer is text only and cannot carry a file, and a chat attachment sent while you wait does not reach this turn: when you need a document, ask the user to save it in the project folder (for example sketches/) and answer with its file name, or to answer with its full path, then read it from there. Ask before writing a partial design that silently leaves the blocked part out."}
- Prefer fixing the design over declaring victory with open DRC/ERC errors.
- When finished, reply with a short status of each milestone.`;
}
