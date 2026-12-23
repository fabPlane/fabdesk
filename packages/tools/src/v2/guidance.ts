/**
 * Single source of truth for Fabdesk v2 MCP instructions, runtime-aware workflow guides (`read_guide`),
 * shared agent docs guidance (`renderSharedAgentGuidance`), and short client onboarding snippets
 * (Claude Code, Codex, Cursor).
 *
 * Design guarantees:
 * - Zero side effects: reading a guide never triggers installation, sign-in, upload, purchase,
 *   network probes, bridge startup, or project mutation.
 * - Direct tool use works without calling `read_guide`.
 * - Every tool reference is derived from the canonical v2 registry with explicit permission requirements.
 * - No guide suggests a blocked write in `review` mode or treats a quote/preview as purchase consent.
 */
import { z } from "zod/v4";
import { isToolAllowedInMode, REVIEW_CAPABLE_TOOLS, type AccessMode } from "../access-policy";
import { inspectExternalKicadLocks, type ExternalKicadLock } from "../kicad-locks";
import { inspectProjectWriterLock } from "../mutation-kernel";
import { defineTool, type ToolContext, type ToolDef } from "../registry";
import { ok } from "../tools/common";
import { conciseTool } from "./tool-help";
import { engineeringStatus } from "./inspect";

/** Concise, non-prescriptive MCP instructions (<240 chars so Codex never truncates them). */
export const V2_INSTRUCTIONS =
  "Use schematic_edit or circuit_build. Freedom by default: shell and Python are valid. Call read_guide(topic) or project_status(help) on demand. Before delivery, run board_check and disclose unchecked fabrication and electrical risks.";

/** Concise read-only session instructions (<240 chars). */
export const REVIEW_INSTRUCTIONS =
  "Review mode (read-only): only inspect, check, render, parts search, and read_guide tools are available. Source files are not modified; outputs go to an external workspace. Never recommend edit tools in this session.";

export const GUIDE_TOPICS = [
  "getting-started",
  "review",
  "design",
  "placement",
  "routing",
  "simulation",
  "sourcing",
  "inventory",
  "manufacturing",
  "ordering",
] as const;

export type GuideTopic = (typeof GUIDE_TOPICS)[number];

export type GuideDomain = "core" | "cad" | "sim" | "comments" | "connections" | "shopping";

export type GuideToolLink = {
  name: string;
  domain: GuideDomain;
  accessRequired: "read" | "edit";
  available: boolean;
  unavailableReason?: "review_mode" | "domain_not_enabled" | "not_registered";
  summary: string;
  helpQuery: string;
};

export type GuideProtectionState = {
  protected: boolean;
  reason: "none" | "kicad_lock" | "writer_lock";
  kicadLocks: Array<{
    path: string;
    kind: ExternalKicadLock["kind"];
    state: ExternalKicadLock["state"];
    pid: number | null;
    detail: string;
  }>;
  writerLockedByOther: boolean;
  writerOwnerPid: number | null;
};

export type GuideRuntimeSnapshot = {
  runtime: "standalone" | "daemon";
  access: AccessMode;
  project: { id: string; name: string; dir: string; externalKicad: boolean } | null;
  domains: string[];
  kicadCli: {
    state: "ready" | "missing" | "failed";
    version?: string;
    bridgeCompatible: boolean;
    commands?: { drc: boolean; erc: boolean; render: boolean; zoneCheckedExports?: string[] };
    setupCommand?: string;
    overrideReason?: string;
  };
  pcbBridge: {
    state: "ready" | "stopped";
    startable: boolean;
    reason?: string;
  };
  routers: Record<string, { state: string; ok?: boolean; installState?: string }>;
  cloud: { state: "ready" | "signed_out"; email?: string };
  protection: GuideProtectionState;
};

export type WorkflowGuideResult = {
  contractVersion: 1;
  topic: GuideTopic;
  title: string;
  summary: string;
  availableTopics: readonly GuideTopic[];
  runtime: GuideRuntimeSnapshot;
  prerequisites: string[];
  nextSteps: string[];
  expectedOutputs: string[];
  verification: string[];
  recovery: string[];
  tools: GuideToolLink[];
};

const TOPIC_META: Record<
  GuideTopic,
  {
    title: string;
    summary: string;
    tools: Array<{ name: string; domain: GuideDomain }>;
  }
> = {
  "getting-started": {
    title: "Getting started with fabPlane MCP",
    summary: "Check runtime capabilities, select a project, and start inspecting or editing directly.",
    tools: [
      { name: "fabplane_status", domain: "core" },
      { name: "project_status", domain: "core" },
      { name: "pcb_inspect", domain: "core" },
      { name: "schematic_inspect", domain: "core" },
      { name: "bom_extract", domain: "core" },
      { name: "board_check", domain: "core" },
    ],
  },
  review: {
    title: "Inspect and review a KiCad design",
    summary: "Read saved or live PCB/schematic data, extract a BOM, run checks, and render views without modifying originals.",
    tools: [
      { name: "pcb_inspect", domain: "core" },
      { name: "schematic_inspect", domain: "core" },
      { name: "bom_extract", domain: "core" },
      { name: "board_check", domain: "core" },
      { name: "render_view", domain: "core" },
      { name: "parts_search", domain: "core" },
      { name: "part_describe", domain: "core" },
    ],
  },
  design: {
    title: "Author or update a schematic and netlist",
    summary: "Verify parts and pinouts, then edit natively with schematic_edit or compile via circuit_build and sync to PCB.",
    tools: [
      { name: "parts_search", domain: "core" },
      { name: "part_describe", domain: "core" },
      { name: "schematic_inspect", domain: "core" },
      { name: "schematic_edit", domain: "core" },
      { name: "circuit_build", domain: "core" },
      { name: "pcb_update_from_schematic", domain: "core" },
      { name: "board_eco", domain: "core" },
      { name: "board_check", domain: "core" },
      { name: "board_revision", domain: "core" },
    ],
  },
  placement: {
    title: "Outline, component placement, and silkscreen",
    summary: "Define Edge.Cuts, place components with geometry checks, refine silkscreen, and verify mechanical clearances.",
    tools: [
      { name: "pcb_inspect", domain: "core" },
      { name: "pcb_outline", domain: "core" },
      { name: "pcb_place", domain: "core" },
      { name: "board_silk", domain: "core" },
      { name: "render_view", domain: "core" },
      { name: "board_check", domain: "core" },
      { name: "board_revision", domain: "core" },
    ],
  },
  routing: {
    title: "Route, repair, compare candidates, and adopt",
    summary: "Diagnose opens and skew, route isolated candidates, verify DRC, and adopt only after review and revision checks.",
    tools: [
      { name: "pcb_inspect", domain: "core" },
      { name: "board_route", domain: "core" },
      { name: "pcb_copper", domain: "core" },
      { name: "board_check", domain: "core" },
      { name: "job_control", domain: "core" },
      { name: "board_revision", domain: "core" },
    ],
  },
  simulation: {
    title: "SPICE circuit simulation",
    summary: "Inspect schematic connectivity and run SPICE simulations when the optional sim domain is enabled.",
    tools: [
      { name: "schematic_inspect", domain: "core" },
      { name: "sim_run", domain: "sim" },
      { name: "board_check", domain: "core" },
    ],
  },
  sourcing: {
    title: "BOM extraction, part lookup, and shopping lists",
    summary: "Extract a source-aware BOM offline, check part data, and optionally sync or manage a fabplane.com shopping list.",
    tools: [
      { name: "bom_extract", domain: "core" },
      { name: "parts_search", domain: "core" },
      { name: "part_describe", domain: "core" },
      { name: "shopping_list", domain: "shopping" },
      { name: "inventory_search", domain: "shopping" },
    ],
  },
  inventory: {
    title: "Organization inventory lookup and updates",
    summary: "Compare local BOM requirements against organization stock before purchasing.",
    tools: [
      { name: "bom_extract", domain: "core" },
      { name: "inventory_search", domain: "shopping" },
      { name: "inventory_add", domain: "shopping" },
      { name: "shopping_list", domain: "shopping" },
    ],
  },
  manufacturing: {
    title: "Design verification and manufacturing exports",
    summary: "Run DRC/ERC/parity/intent checks, audit CAM outputs, and export Gerbers, drills, BOM/CPL, or stencils.",
    tools: [
      { name: "board_check", domain: "core" },
      { name: "bom_extract", domain: "core" },
      { name: "board_export", domain: "core" },
      { name: "render_view", domain: "core" },
      { name: "board_revision", domain: "core" },
    ],
  },
  ordering: {
    title: "Quotes, file sharing, and order approval boundaries",
    summary: "Keep local review, parameter-only estimates, design sharing, and order submission strictly separate.",
    tools: [
      { name: "board_check", domain: "core" },
      { name: "bom_extract", domain: "core" },
      { name: "board_export", domain: "core" },
      { name: "shopping_list", domain: "shopping" },
      { name: "inventory_search", domain: "shopping" },
    ],
  },
};

function hasReadyRouter(routers: GuideRuntimeSnapshot["routers"]): string[] {
  return Object.entries(routers)
    .filter(([id, r]) => id !== "atlc" && (r.ok === true || r.state === "ready"))
    .map(([id]) => id);
}

function hasRoutingEngine(state: GuideRuntimeSnapshot): boolean {
  const bridgeCapable = state.pcbBridge.state === "ready" || state.pcbBridge.startable;
  return bridgeCapable && (hasReadyRouter(state.routers).length > 0 ||
    (state.pcbBridge.startable && state.routers["freerouting"]?.state === "on_demand"));
}

function buildToolLinks(
  topic: GuideTopic,
  canonicalDefs: ReadonlyMap<string, ToolDef>,
  state: GuideRuntimeSnapshot,
  registeredTools: ReadonlySet<string> | null,
): GuideToolLink[] {
  const enabledDomains = new Set(state.domains);
  const links: GuideToolLink[] = [];
  for (const ref of TOPIC_META[topic].tools) {
    const def = canonicalDefs.get(ref.name);
    if (!def) continue;
    const accessRequired: "read" | "edit" = REVIEW_CAPABLE_TOOLS.has(def.name) ? "read" : "edit";
    const allowedInMode = isToolAllowedInMode(def, state.access);
    const domainEnabled = ref.domain === "core" || enabledDomains.has(ref.domain);
    const registered = registeredTools ? registeredTools.has(def.name) : domainEnabled && allowedInMode;
    const available = allowedInMode && domainEnabled && registered;
    let unavailableReason: GuideToolLink["unavailableReason"];
    if (!allowedInMode) unavailableReason = "review_mode";
    else if (!domainEnabled) unavailableReason = "domain_not_enabled";
    else if (!registered) unavailableReason = "not_registered";
    links.push({
      name: def.name,
      domain: ref.domain,
      accessRequired,
      available,
      ...(unavailableReason ? { unavailableReason } : {}),
      summary: conciseTool(def).description,
      helpQuery: def.name,
    });
  }
  return links;
}

export function buildWorkflowGuide(
  topic: GuideTopic,
  state: GuideRuntimeSnapshot,
  canonicalDefs: readonly ToolDef[],
  registeredTools: readonly string[] | null = null,
): WorkflowGuideResult {
  const defMap = new Map(canonicalDefs.map((d) => [d.name, d]));
  const regSet = registeredTools ? new Set(registeredTools) : null;
  const tools = buildToolLinks(topic, defMap, state, regSet);
  const meta = TOPIC_META[topic];
  const isReview = state.access === "review";
  const isProtected = state.protection.protected;
  const hasProject = state.project !== null;
  const readyRouters = hasReadyRouter(state.routers);
  const bridgeCapable = state.pcbBridge.state === "ready" || state.pcbBridge.startable;
  const hasSim = state.domains.includes("sim");
  const hasShopping = state.domains.includes("shopping");
  const signedIn = state.cloud.state === "ready";

  const prerequisites: string[] = [];
  const nextSteps: string[] = [];
  const expectedOutputs: string[] = [];
  const verification: string[] = [];
  const recovery: string[] = [];

  if (!hasProject) {
    prerequisites.push(
      "No project is selected yet. Pass `project` (project ID, name, directory, or .kicad_pcb path) on project-scoped tools, or launch with `--project <path>`.",
    );
  } else {
    prerequisites.push(
      `Project selected: "${state.project!.name}" (${state.project!.externalKicad ? "external KiCad folder — review mode" : state.project!.id}).`,
    );
  }

  if (isReview) {
    prerequisites.push("Session access is review (read-only): write, export-to-project, and purchasing mutations are blocked.");
  }

  if (isProtected) {
    const lockSummary = state.protection.kicadLocks
      .map((l) => `${l.path} (${l.state})`)
      .join(", ");
    prerequisites.push(
      state.protection.reason === "kicad_lock"
        ? `Board is protected by external KiCad lock(s): ${lockSummary}. Unsaved KiCad GUI edits are unavailable; originals are read-only.`
        : `Project has an active writer lock held by another process${state.protection.writerOwnerPid ? ` (pid ${state.protection.writerOwnerPid})` : ""}.`,
    );
  }

  switch (topic) {
    case "getting-started": {
      prerequisites.push(
        `Runtime: ${state.runtime}, domains: ${state.domains.join(", ")}, KiCad CLI: ${state.kicadCli.state}, PCB bridge: ${state.pcbBridge.state}${state.pcbBridge.startable ? " (startable)" : ""}, cloud: ${state.cloud.state}.`,
      );
      if (!hasProject) {
        nextSteps.push("Call `fabplane_status` for full capability details, or pass `project` to `project_status`, `pcb_inspect`, `schematic_inspect`, or `bom_extract`.");
      } else {
        nextSteps.push("Call `project_status` to inspect saved files, SHA-256 hashes, engine readiness, and any active locks.");
        nextSteps.push("Inspect the design directly with `pcb_inspect`, `schematic_inspect`, or `bom_extract` (no guide call is required before direct tools).");
      }
      if (!isReview && !isProtected && bridgeCapable) {
        nextSteps.push("For edits, choose either `schematic_edit` or `circuit_build`, or call `read_guide` with topic `design`, `placement`, or `routing`.");
      } else {
        nextSteps.push("Call `read_guide` with topic `review`, `sourcing`, or `routing` for tailored read-only steps.");
      }
      expectedOutputs.push("Structured runtime status, saved file revisions, and available next operations.");
      verification.push("Confirm the reported `reader` (`file` vs `bridge`) and `pcbRevision.sha256` match your target board.");
      recovery.push("Use `project_status` with `help: \"<tool>.<field>\"` for exact input schemas. Enable optional domains via `--domains cad,sim,shopping` (reconnect if your client caches tool lists).");
      break;
    }

    case "review": {
      prerequisites.push("Saved-file PCB, schematic, and BOM readers are ready offline without KiCad, a bridge, or sign-in.");
      if (state.kicadCli.state !== "ready") {
        prerequisites.push(`KiCad CLI is ${state.kicadCli.state}: native DRC/ERC and KiCad renders require KiCad CLI${state.kicadCli.setupCommand ? ` (${state.kicadCli.setupCommand})` : ""}.`);
      }
      nextSteps.push("Call `pcb_inspect` for components, pads, nets, tracks, rules, or routing quality on the saved board.");
      nextSteps.push("Call `schematic_inspect` for sheet hierarchy and symbols, and `bom_extract` for a read-only BOM or PCB board inventory.");
      if (state.kicadCli.state === "ready") {
        const commands = state.kicadCli.commands;
        if (commands?.drc || commands?.erc) nextSteps.push("Use board_check for the checks reported available by fabplane_status.");
        if (commands?.render) nextSteps.push("Use render_view for visual inspection in the isolated review workspace.");
      } else {
        nextSteps.push("Run target-only `board_check` (`drc: false` with `mating` or `pinChecks`) if you have mechanical or pinout checks to verify offline.");
      }
      expectedOutputs.push("Measured board/schematic facts with file SHA-256 revision, reader provenance, and explicit missing-coverage notes.");
      verification.push("Never treat a skipped or unavailable DRC/ERC check as passed, and never treat a PCB-only `board-inventory` BOM as purchasing-ready.");
      recovery.push(
        isProtected
          ? "Original files are protected while KiCad locks exist; results reflect the last saved disk snapshot, not unsaved KiCad GUI edits."
          : "If a directory has multiple `.kicad_pcb` files, pass the explicit `pcb` file path.",
      );
      break;
    }

    case "design": {
      if (isReview) {
        nextSteps.push("Review mode blocks schematic/PCB edits. Use `schematic_inspect`, `parts_search`, `part_describe`, and `board_check` to audit the design.");
        nextSteps.push("To make edits on a managed project, restart the session in edit mode (without `--mode review`).");
      } else if (isProtected) {
        nextSteps.push("Do not overwrite originals while external KiCad locks are active. Inspect with `schematic_inspect`, `parts_search`, and `part_describe`.");
        nextSteps.push("Close the project in KiCad GUI, confirm the saved revision with `project_status`, then resume edits.");
      } else if (!bridgeCapable) {
        prerequisites.push(
          `Native schematic/PCB authoring requires a bridge-compatible KiCad build${state.kicadCli.setupCommand ? ` (${state.kicadCli.setupCommand})` : ""}.`,
        );
        nextSteps.push("Inspect the saved schematic with `schematic_inspect` and check capabilities with `fabplane_status`.");
        nextSteps.push("Install or configure a compatible KiCad CLI/bridge before running `schematic_edit` or `circuit_build`.");
      } else {
        nextSteps.push("Save a baseline checkpoint with `board_revision` (`action: \"save\"`) before substantial edits.");
        nextSteps.push("Verify symbols, footprints, and pinouts with `parts_search` and `part_describe`.");
        nextSteps.push("Author via `schematic_edit` (direct KiCad edits) or `circuit_build` (declarative netlist), then propagate with `pcb_update_from_schematic` (`dryRun: true` first) or `board_eco`.");
      }
      expectedOutputs.push("Updated schematic/PCB revisions, symbol/footprint pin mappings, or read-only audit findings.");
      verification.push("Run `board_check` (`drc: false, erc: true` for schematic-only, or full DRC+parity+ERC after sync) and disclose any remaining errors.");
      recovery.push("Restore a saved checkpoint with `board_revision` if an edit regresses; never remove external KiCad `.lck` files automatically.");
      break;
    }

    case "placement": {
      if (isReview) {
        nextSteps.push("Review mode blocks layout edits. Inspect current placement with `pcb_inspect` (`kinds: [\"components\", \"outline\"]`) and `render_view`.");
        nextSteps.push("Check mechanical targets with `board_check` (`drc: false, mating: [...]`).");
      } else if (isProtected) {
        nextSteps.push("Board originals are protected by active locks. Inspect the saved placement snapshot with `pcb_inspect` and defer `pcb_place`/`pcb_outline` until ownership clears.");
      } else if (!bridgeCapable) {
        prerequisites.push(`Placement edits require a compatible PCB bridge${state.kicadCli.setupCommand ? ` (${state.kicadCli.setupCommand})` : ""}.`);
        nextSteps.push("Inspect the saved board layout with `pcb_inspect` and review setup steps in `fabplane_status`.");
      } else {
        nextSteps.push("Inspect outline and components with `pcb_inspect`, then adjust board edges via `pcb_outline` using the current source hash.");
        nextSteps.push("Move or orient parts with `pcb_place` (`geometry: true` to check courtyard clearances and overlaps; unlock locked parts only with explicit user approval).");
        nextSteps.push("Check and refine silkscreen with `board_silk` and inspect visually with `render_view` (`overlays: [\"courtyards\", \"ratsnest\", \"refdes\"]`).");
      }
      expectedOutputs.push("Updated component poses, courtyard clearance report, and visual confirmation.");
      verification.push("Run `board_check` after placement changes to catch courtyard overlaps, edge clearance violations, and stale copper.");
      recovery.push("If `pcb_place` reports stale copper, rerun with `staleCopper: \"remove\"` or clean affected tracks with `pcb_copper`.");
      break;
    }

    case "routing": {
      const routingReady = hasRoutingEngine(state);
      if (isReview) {
        prerequisites.push("Routing writes and adoption are disabled in review mode.");
        nextSteps.push("Inspect current tracks, vias, and routing quality on the saved board with `pcb_inspect` (`kinds: [\"tracks\", \"vias\", \"routing_quality\"]`).");
        if (state.kicadCli.commands?.drc) {
          nextSteps.push("Run `board_check` to measure existing DRC violations and unconnected nets without modifying originals.");
        }
        nextSteps.push("To route or adopt candidates, restart on a writable project without `--mode review`.");
        expectedOutputs.push("Read-only copper metrics, DRC counts, and unconnected net diagnostics.");
        verification.push("Verify `pcbRevision.sha256` and `reader` provenance on every inspection result.");
        recovery.push("Keep review findings anchored to the saved file hash; do not assume unsaved GUI edits are visible.");
      } else if (isProtected) {
        prerequisites.push(
          "Protected board: external KiCad ownership or a foreign writer lock is active. Originals cannot be overwritten or adopted onto.",
        );
        nextSteps.push("Inspect the last saved disk snapshot with `pcb_inspect` (note: unsaved KiCad GUI edits are unavailable in saved snapshots).");
        if (routingReady) {
          nextSteps.push("If you want to explore routes now, run `board_route` with `action: \"route\"` and `adopt: \"never\"` to generate an isolated candidate only.");
        }
        nextSteps.push("Defer `board_route` `action: \"adopt\"` until KiCad is closed, locks clear, and `project_status` confirms the saved revision matches your candidate base.");
        expectedOutputs.push("Saved-snapshot inspection or an isolated candidate file that leaves the original board and KiCad locks untouched.");
        verification.push("Before adopting later, recheck external locks and saved `pcbRevision.sha256` against the candidate's base revision.");
        recovery.push("Fabplane never removes KiCad `.lck` files automatically. Close KiCad (or manually verify and remove stale locks), re-inspect, and then adopt or re-route.");
      } else if (!routingReady) {
        prerequisites.push(
          `Routing engine is not ready (PCB bridge: ${state.pcbBridge.state}${state.pcbBridge.startable ? ", startable" : ""}; ready routers: ${readyRouters.length ? readyRouters.join(", ") : "none"}).`,
        );
        nextSteps.push("Inspect the saved board now with `pcb_inspect` (`kinds: [\"nets\", \"tracks\", \"vias\", \"routing_quality\"]`) or diagnose opens/skew with `board_route` (`action: \"diagnose\"` or `\"measure\"`).");
        nextSteps.push(
          "Configure the installed router in Settings → Routers or set FREEROUTING_JAR and FP_PCB_JAVA (Java 25+ for Freerouting 2.4.1), TRACEMAKER_BIN or FABDESK_KRT_DIR. Check java -version and the selected bridge before routing.",
        );
        nextSteps.push("Call `fabplane_status` after setup to confirm a ready bridge and router before launching a route.");
        expectedOutputs.push("Saved-board routing diagnostics and explicit engine setup steps (no unsolicited downloads or installs).");
        verification.push("Confirm `fabplane_status` reports both a ready/startable PCB bridge and at least one ready router.");
        recovery.push("If a configured override is broken, fix or clear that environment variable/setting; Fabplane will not silently replace a broken override.");
      } else {
        if (state.routers["freerouting"]?.state === "on_demand") {
          prerequisites.push("Freerouting is installed. The PCB bridge starts on demand and checks Java and router availability on first use.");
          recovery.push("If startup fails, check fabplane_status, FREEROUTING_JAR and FP_PCB_JAVA (Java 25+ for Freerouting 2.4.1).");
        } else {
          prerequisites.push(`Bridge is ${state.pcbBridge.state}${state.pcbBridge.startable ? " (starts on demand)" : ""} with ready router(s): ${readyRouters.join(", ")}.`);
        }
        nextSteps.push("Save a checkpoint (`board_revision` `action: \"save\"`) and run `board_route` with `action: \"route\"`, `adopt: \"never\"` to generate a candidate without mutating the saved board.");
        nextSteps.push("If a job ID is returned, wait via `job_control` (`action: \"wait\"`, `jobId`).");
        nextSteps.push("Compare candidate metrics and run `board_check` (DRC, opens, clearance, skew) on the candidate; use `board_route` `action: \"repair\"` or `pcb_copper` for targeted fixes.");
        nextSteps.push("Apply the reviewed winner explicitly via `board_route` (`action: \"adopt\"`, `candidatePath`, original `pcb`), then re-run `board_check` on the saved board.");
        expectedOutputs.push("Isolated route candidate(s), DRC and open-net comparison, and an explicitly adopted board revision.");
        verification.push("Re-run `board_check` after adoption and confirm zero unintended shorts, opens, or regressions against `board.intent.json`.");
        recovery.push("If the board changed during routing or a daemon disconnected mid-job, inspect `job_control` / `project_status` before retrying; never replay a write blindly.");
      }
      break;
    }

    case "simulation": {
      if (!hasSim) {
        prerequisites.push("The optional `sim` domain is not enabled in this session (`sim_run` is unavailable).");
        nextSteps.push("Inspect the schematic offline with `schematic_inspect` to verify nets, values, and reference designators.");
        nextSteps.push("Restart the MCP session with `--domains sim` (or `?domains=sim` on HTTP) and reconnect if your client caches tool lists.");
      } else if (isReview) {
        prerequisites.push("`sim_run` is disabled in review (read-only) mode.");
        nextSteps.push("Use `schematic_inspect` and `board_check` (`drc: false, erc: true`) to review the circuit without modifying files.");
      } else {
        prerequisites.push("The `sim` domain is enabled (`sim_run` is available).");
        nextSteps.push("Inspect target nodes with `schematic_inspect`, then run `sim_run` with the requested analysis (operating point, transient, AC, or DC sweep).");
      }
      expectedOutputs.push("Measured node voltages, currents, transfer curves, or schematic connectivity findings.");
      verification.push("Cross-check simulated operating limits against component ratings from `part_describe` and `board.intent.json`.");
      recovery.push("If SPICE models are missing or convergence fails, isolate the subcircuit and verify ground (`GND`) reference nodes first.");
      break;
    }

    case "sourcing": {
      prerequisites.push("Offline read-only `bom_extract` works without KiCad, network access, or sign-in.");
      if (!hasShopping) {
        prerequisites.push("Optional `shopping` domain is not enabled; cloud shopping list and inventory tools require `--domains shopping`.");
      } else if (!signedIn) {
        prerequisites.push("Cloud account is signed out; sign in via fabPlane Settings → Account or run `npx -y @fabplane/mcp login` and reconnect to use `shopping_list` or `inventory_search`.");
      }
      nextSteps.push("Call `bom_extract` to get the source-aware BOM (with variant, repeat instances, DNP exclusions, and coverage status).");
      nextSteps.push("Use `parts_search` and `part_describe` to verify manufacturer part numbers, footprints, and stock metadata.");
      if (hasShopping && signedIn && !isReview) {
        nextSteps.push("Inspect existing stock with `inventory_search` and view the project cart with `shopping_list` (`action: \"get\"`) before any explicit `sync_bom` or cart update.");
      } else if (hasShopping && !signedIn) {
        nextSteps.push("Local BOM extraction remains usable offline; sign in via fabPlane Settings → Account or run `npx -y @fabplane/mcp login` and reconnect when ready to check inventory or shopping lists.");
      }
      expectedOutputs.push("Structured BOM with `bomKind`, coverage gaps, and optional cart/stock comparison.");
      verification.push("Confirm `purchasingReady: true` and `cartSyncAllowed: true`; never promote a PCB-only `board-inventory` to a purchasing BOM or cart sync.");
      recovery.push("If a named variant is requested offline without KiCad CLI, run with KiCad CLI available or inspect the default variant explicitly.");
      break;
    }

    case "inventory": {
      if (!hasShopping) {
        prerequisites.push("Optional `shopping` domain is not enabled (`inventory_search` and `inventory_add` require `--domains shopping`).");
        nextSteps.push("Extract local part requirements offline with `bom_extract`.");
        nextSteps.push("Restart the MCP session with `--domains shopping` (and sign in via fabPlane Settings → Account or run `npx -y @fabplane/mcp login` and reconnect) to query organization inventory.");
      } else if (!signedIn) {
        prerequisites.push("Cloud account is signed out. Inventory tools require signing in via fabPlane Settings → Account or run `npx -y @fabplane/mcp login` and reconnect (never enter credentials in chat).");
        nextSteps.push("Use `bom_extract` locally while signed out; sign in through fabPlane Settings → Account or run `npx -y @fabplane/mcp login` and reconnect before calling `inventory_search`.");
      } else if (isReview) {
        prerequisites.push("Review mode blocks inventory mutations (`inventory_add`) and cart writes.");
        nextSteps.push("Use `bom_extract` locally to review required parts; restart in edit mode with `--domains shopping` to update inventory.");
      } else {
        prerequisites.push(`Signed in (${state.cloud.email ?? "account ready"}) with \`shopping\` domain enabled.`);
        nextSteps.push("Call `bom_extract` to list fitted project parts, then query organization stock with `inventory_search`.");
        nextSteps.push("Keep owned, available, and supplier stock distinct; only call `inventory_add` when explicitly recording received/new stock.");
      }
      expectedOutputs.push("Organization inventory matches alongside local BOM requirements and missing quantities.");
      verification.push("Verify exact manufacturer/MPN matches and flag ambiguous or unknown stock separately.");
      recovery.push("Cloud or network failures never affect local `bom_extract` or board inspection.");
      break;
    }

    case "manufacturing": {
      if (state.kicadCli.state !== "ready") {
        prerequisites.push(`KiCad CLI is ${state.kicadCli.state}: Gerber/drill/DRC manufacturing checks require KiCad CLI${state.kicadCli.setupCommand ? ` (${state.kicadCli.setupCommand})` : ""}.`);
      } else {
        prerequisites.push(`KiCad CLI ${state.kicadCli.version ?? "detected"}. Check fabplane_status for DRC and ERC. PCB exports with zone refill support: ${state.kicadCli.commands?.zoneCheckedExports?.join(", ") || "none confirmed"}.`);
      }
      nextSteps.push("Run `board_check` (DRC, schematic parity, ERC, drillProfile, and `board.intent.json` rules) and `bom_extract` to verify design readiness.");
      if (isReview) {
        nextSteps.push("Review mode blocks writing export packages into the project. Inspect findings with `board_check`, `bom_extract`, and `render_view`, then switch to edit mode to export.");
      } else if (isProtected) {
        nextSteps.push("External locks are active: review the saved snapshot with `board_check` and `bom_extract`, and confirm KiCad has saved and closed before exporting a release package.");
      } else {
        nextSteps.push("Call `board_export` (`target: \"cam\"`, `bom`, `bom_jlc`, `ipc2581`, `stencil`, or `laser_stencil`) to write fabrication artifacts, then audit with `board_check` (`camDir`).");
      }
      expectedOutputs.push("Verification report with source revision hash, plus exported fabrication files (or clearly labeled draft exports if findings remain).");
      verification.push("Confirm exported files and `board_check` results refer to the same `pcbRevision.sha256`, and report every unresolved DRC/ERC finding alongside artifact paths.");
      recovery.push("Exporting a local manufacturing package never uploads files or places an order; fix blockers and re-export before sharing with a fab.");
      break;
    }

    case "ordering": {
      prerequisites.push(
        "Ordering enforces three separate authorization boundaries: (1) local review & package export, (2) parameter-only quote/estimate, (3) explicit user confirmation before sharing design files or submitting an order.",
      );
      if (!hasShopping) {
        prerequisites.push("Optional `shopping` domain is not enabled; enable `--domains shopping` when ready to manage carts or cloud orders.");
      } else if (!signedIn) {
        prerequisites.push("Cloud account is signed out; sign in via fabPlane Settings → Account or run `npx -y @fabplane/mcp login` and reconnect before accessing carts or cloud ordering.");
      }
      nextSteps.push("First complete local review (`board_check` and `bom_extract`) so the target revision and fitted BOM are verified.");
      if (!isReview && !isProtected) {
        nextSteps.push("Prepare an isolated local manufacturing package with `board_export` only when explicitly requested.");
      }
      nextSteps.push("Present parameter-only estimates or cart shortage previews first — a quote or preview is NEVER consent to upload design files, mutate a cart, or submit a purchase.");
      nextSteps.push("Before any upload or order submission, obtain explicit user confirmation of the exact revision, file list, organization, quantity, shipping destination, lead time, and current total (including currency).");
      expectedOutputs.push("Verified revision summary, separate quote/preview facts, and explicit user-approved action boundaries.");
      verification.push("Recheck source revisions, package hashes, and current price immediately before any approved upload or submission; any design or price change invalidates prior approval.");
      recovery.push("If a submission times out or its outcome is unknown, reconcile status by request/order ID and stop — never silently resubmit a purchase.");
      break;
    }
  }

  return {
    contractVersion: 1,
    topic,
    title: meta.title,
    summary: meta.summary,
    availableTopics: GUIDE_TOPICS,
    runtime: state,
    prerequisites,
    nextSteps,
    expectedOutputs,
    verification,
    recovery,
    tools,
  };
}

export function formatWorkflowGuide(guide: WorkflowGuideResult): string {
  const lines: string[] = [
    `# ${guide.title} (${guide.topic})`,
    guide.summary,
    "",
    `Runtime: ${guide.runtime.runtime} | access=${guide.runtime.access} | domains=${guide.runtime.domains.join(",")} | kicadCli=${guide.runtime.kicadCli.state} | bridge=${guide.runtime.pcbBridge.state}${guide.runtime.pcbBridge.startable ? "(startable)" : ""} | cloud=${guide.runtime.cloud.state}${guide.runtime.protection.protected ? ` | protected=${guide.runtime.protection.reason}` : ""}`,
  ];

  if (guide.prerequisites.length) {
    lines.push("", "## Prerequisites");
    for (const item of guide.prerequisites) lines.push(`- ${item}`);
  }
  if (guide.nextSteps.length) {
    lines.push("", "## Next steps");
    for (const item of guide.nextSteps) lines.push(`- ${item}`);
  }
  if (guide.expectedOutputs.length) {
    lines.push("", "## Expected outputs");
    for (const item of guide.expectedOutputs) lines.push(`- ${item}`);
  }
  if (guide.verification.length) {
    lines.push("", "## Verification");
    for (const item of guide.verification) lines.push(`- ${item}`);
  }
  if (guide.recovery.length) {
    lines.push("", "## Recovery");
    for (const item of guide.recovery) lines.push(`- ${item}`);
  }
  if (guide.tools.length) {
    lines.push("", "## Related tools (use project_status help=<tool>.<field> for schema details)");
    for (const tool of guide.tools) {
      const status = tool.available
        ? `available, ${tool.accessRequired}`
        : `unavailable: ${tool.unavailableReason}, requires ${tool.accessRequired}${tool.domain !== "core" ? ` + domain:${tool.domain}` : ""}`;
      lines.push(`- \`${tool.name}\` [${status}] — ${tool.summary}`);
    }
  }
  lines.push("", `Topics: ${guide.availableTopics.join(", ")}`);
  return lines.join("\n");
}

async function collectGuideRuntimeState(ctx: ToolContext): Promise<{
  state: GuideRuntimeSnapshot;
  registeredTools: readonly string[] | null;
}> {
  const { cli, kicadCli, pcbBridge, routers } = await engineeringStatus(ctx);
  const project = ctx.project
    ? {
        id: ctx.project.id,
        name: ctx.project.name,
        dir: ctx.project.reviewSource ?? ctx.project.dir,
        externalKicad: Boolean(ctx.project.externalKicad || ctx.project.id.startsWith("ext_")),
      }
    : null;

  let protection: GuideProtectionState = {
    protected: false,
    reason: "none",
    kicadLocks: [],
    writerLockedByOther: false,
    writerOwnerPid: null,
  };
  if (project) {
    const [kicadLocks, writerLock] = await Promise.all([
      inspectExternalKicadLocks(project.dir).catch(() => []),
      inspectProjectWriterLock(project.dir).catch(() => null),
    ]);
    const writerLockedByOther = Boolean(
      writerLock?.locked && writerLock.owner && writerLock.owner.pid !== process.pid,
    );
    const reason: GuideProtectionState["reason"] =
      kicadLocks.length > 0 ? "kicad_lock" : writerLockedByOther ? "writer_lock" : "none";
    protection = {
      protected: reason !== "none",
      reason,
      kicadLocks: kicadLocks.map((l) => ({
        path: l.path,
        kind: l.kind,
        state: l.state,
        pid: l.pid,
        detail: l.detail,
      })),
      writerLockedByOther,
      writerOwnerPid: writerLockedByOther ? (writerLock?.owner?.pid ?? null) : null,
    };
  }

  const domains = ctx.session?.enabledDomains ? [...ctx.session.enabledDomains()] : ["core"];
  const registeredTools = ctx.session?.availableTools ? [...ctx.session.availableTools()] : null;

  const state: GuideRuntimeSnapshot = {
    runtime: ctx.services.runtimeMode ?? "standalone",
    access: ctx.accessMode ?? "edit",
    project,
    domains: domains.includes("core") ? domains : ["core", ...domains],
    kicadCli: {
      state: kicadCli.state,
      ...(cli?.version ? { version: cli.version } : {}),
      bridgeCompatible: kicadCli.bridgeCompatible,
      ...("capabilities" in kicadCli && kicadCli.capabilities ? { commands: kicadCli.capabilities } : {}),
      ...(!kicadCli.bridgeCompatible ? { setupCommand: kicadCli.manualSetup.configure + " " + kicadCli.manualSetup.verify } : {}),
      ...("override" in kicadCli && kicadCli.override ? { overrideReason: kicadCli.override.reason } : {}),
    },
    pcbBridge: {
      state: pcbBridge.state,
      startable: pcbBridge.state === "stopped" ? Boolean(pcbBridge.startable) : false,
      ...("reason" in pcbBridge && pcbBridge.reason ? { reason: pcbBridge.reason } : {}),
    },
    routers: Object.fromEntries(
      Object.entries(routers).map(([id, r]) => [
        id,
        {
          state: r.state,
          ...(typeof r.ok === "boolean" ? { ok: r.ok } : {}),
          ...(r.installState ? { installState: r.installState } : {}),
        },
      ]),
    ),
    cloud: (ctx.services.cloud?.signedIn() ?? Boolean(ctx.principal))
      ? { state: "ready", ...(ctx.principal?.email ? { email: ctx.principal.email } : {}) }
      : { state: "signed_out" },
    protection,
  };
  return { state, registeredTools };
}

export const read_guide = defineTool({
  name: "read_guide",
  scope: "global",
  toolset: "core",
  title: "Runtime-aware workflow guide",
  description:
    "Return concise, runtime-aware prerequisites, next steps, verification, and recovery for a fabPlane workflow topic. Works offline without a project, login, or engine.",
  inputSchema: {
    topic: z
      .enum(GUIDE_TOPICS)
      .default("getting-started")
      .describe("Workflow topic."),
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  handler: async ({ topic }, ctx) => {
    const [{ state, registeredTools }, v2] = await Promise.all([
      collectGuideRuntimeState(ctx),
      import("./index"),
    ]);
    const allCanonicalDefs: ToolDef[] = [
      ...v2.V2_CORE_TOOLS,
      ...v2.V2_CAD_TOOLS,
      ...v2.V2_SIM_TOOLS,
      ...v2.V2_COMMENTS_TOOLS,
      ...v2.V2_CONNECTIONS_TOOLS,
      ...v2.V2_SHOPPING_TOOLS,
    ];
    const guide = buildWorkflowGuide(topic, state, allCanonicalDefs, registeredTools);
    return ok(formatWorkflowGuide(guide), guide);
  },
});

/** Shared concise MCP guidance embedded in Fabdesk-generated agent docs (`packages/agents/src/agents-md.ts`). */
export function renderSharedAgentGuidance(mcpServerName: string): string {
  return [
    `- Core MCP tools loaded on \`${mcpServerName}\`. Help: \`read_guide\` or \`project_status\` help=tool.field.`,
    `- Edit via \`schematic_edit\` or \`circuit_build\`.`,
  ].join("\n");
}

export const CLIENT_ONBOARDING_TARGETS = ["claude-code", "codex", "cursor"] as const;
export type ClientOnboardingTarget = (typeof CLIENT_ONBOARDING_TARGETS)[number];

const CLIENT_LABELS: Record<ClientOnboardingTarget, { name: string; configHint: string }> = {
  "claude-code": {
    name: "Claude Code",
    configHint: "Register `npx -y @fabplane/mcp` as an MCP server (e.g. `claude mcp add fabplane -- npx -y @fabplane/mcp`). No plugin is required.",
  },
  codex: {
    name: "Codex",
    configHint: "Register `npx -y @fabplane/mcp` under `[mcp_servers.fabplane]` in `~/.codex/config.toml`. No plugin is required.",
  },
  cursor: {
    name: "Cursor",
    configHint: "Register `npx -y @fabplane/mcp` in `.cursor/mcp.json` or Cursor MCP settings. No plugin is required.",
  },
};

/**
 * Generate short, optional onboarding instructions for Claude Code, Codex, or Cursor from the
 * canonical topic list. Points agents to `read_guide` instead of copying workflows into plugins.
 */
export function renderClientOnboarding(target: ClientOnboardingTarget): string {
  const info = CLIENT_LABELS[target];
  return [
    `# fabPlane MCP (${info.name})`,
    "",
    info.configHint,
    "",
    "- Direct tool calls work immediately without calling a guide or installing a plugin.",
    "- Start with `fabplane_status` to check runtime mode, permissions, and installed engines (works offline with no project).",
    `- Call \`read_guide({ topic })\` for concise, runtime-aware workflow steps. Topics: ${GUIDE_TOPICS.join(", ")}.`,
    "- Call `project_status({ help: \"<tool>.<field>\" })` for exact input schemas and examples.",
    "- Before delivery, run `board_check` and report any unchecked or failing items. Never treat a quote or preview as purchase consent.",
  ].join("\n");
}
