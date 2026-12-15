/**
 * Fabdesk v2 Agent Tool Surface: flat, strongly typed, direct-engine MCP primitives.
 *
 * Design guarantees:
 * - Zero untyped `params: Record<string, unknown>` wrapper bags.
 * - Zero tuple JSON Schemas (Codex silently drops tools with array-form `items`).
 * - Zero dynamic discovery (`capability_search`, `capability_call`, `load_toolset` omitted).
 * - Zero Desktop QA/UI RPCs (`app_*`, `silk_art`, `render_pcb_readiness`, `render_board_layers` omitted).
 * - Equal authoring choice (`schematic_edit` and `circuit_build` both first-class).
 * - Facts, not workflow policing: KiCad/router measurements are bounded data (`isError: false`).
 * - Desktop UI HTTP routes are isolated behind `createUiToolRegistry()`; v2 is the default agent surface.
 */
import { ToolRegistry, type ToolDef } from "../registry";
import { appTools } from "../tools/app";
import { request_project_creation } from "../tools/core";
import { v2InspectTools } from "./inspect";
import { v2CheckTools } from "./check";
import { v2PartsTools } from "./parts";
import { v2AuthorTools } from "./author";
import { v2PcbTools } from "./pcb";
import { v2RouteTools } from "./route";
import { v2DeliverTools } from "./deliver";
import { V2_CAD_TOOLS, V2_SIM_TOOLS } from "./domains";
import {
  V2_COMMENTS_TOOLS,
  V2_CONNECTIONS_TOOLS,
  V2_SHOPPING_TOOLS,
} from "./workspace";

export {
  V2_CAD_TOOLS,
  V2_SIM_TOOLS,
  V2_COMMENTS_TOOLS,
  V2_CONNECTIONS_TOOLS,
  V2_SHOPPING_TOOLS,
};
export * from "./inspect";
export * from "./check";
export * from "./parts";
export * from "./author";
export * from "./pcb";
export * from "./route";
export * from "./deliver";
export * from "./workspace";

function asV2Core(def: unknown): ToolDef {
  return { ...(def as ToolDef), toolset: "core" };
}

export const V2_CORE_TOOLS: readonly ToolDef[] = [
  // Inspect & Verify (4)
  ...v2InspectTools.map(asV2Core),
  ...v2CheckTools.map(asV2Core),
  // Parts & Authoring (5 — equal choice of schematic_edit & circuit_build)
  ...v2PartsTools.map(asV2Core),
  ...v2AuthorTools.map(asV2Core),
  // Direct PCB Layout, Copper, ECO & Silkscreen (5)
  ...v2PcbTools.map(asV2Core),
  // Unified Routing & Durable Jobs (2)
  ...v2RouteTools.map(asV2Core),
  // Render, Export & Revision History (3)
  ...v2DeliverTools.map(asV2Core),
  // Planning / Project Handoff (1)
  asV2Core(request_project_creation),
];

export const V2_CORE_TOOL_NAMES: readonly string[] = V2_CORE_TOOLS.map((t) => t.name);

/** Concise, non-prescriptive MCP instructions for Fabdesk v2 agent sessions. */
export const V2_INSTRUCTIONS = [
  "Project-scoped tools operate on the selected project unless `project` is supplied. All core PCB tools are already loaded; no toolset discovery is needed.",
  "Authoring: both schematic_edit (native KiCad schematic edits) and circuit_build (circuit.netlist.json compiler) are first-class; choose whichever fits the task, then run pcb_update_from_schematic if editing the schematic directly.",
  "Layout & routing: use pcb_place, pcb_outline, and pcb_copper for direct PCB edits; use board_eco for coordinated routed-board ECOs across schematic+PCB; use board_route for any installed router (freerouting, fab_router, krt, tracemaker) with automatic seed-width preservation and side-by-side variants; use job_control for long-running job IDs.",
  "Verification & delivery: board_check runs refilled-zone project-severity KiCad DRC (with schematic parity) and ERC, returning facts (isError=false on design findings) with full reports under reports/. Use render_view for bounded visual checks, board_export for refilled-zone CAM/Gerbers/BOM/CPL/stencils, and board_revision for checkpoints/diffs.",
  "Freedom by default: direct native KiCad file edits, Python scripts, and kicad-cli via shell are also valid whenever an operation (such as editing footprint pad geometry in place) is not covered by a dedicated MCP tool; always verify the saved board afterward with board_check.",
  "Never create symlinks in the project root. Respect KiCad locked items unless the user approves unlocking them.",
].join(" ");

/** True: the flat direct-engine v2 MCP surface is the default agent surface (CP4). */
export function isMcpV2Enabled(_env: NodeJS.ProcessEnv = process.env): boolean {
  return true;
}

/** Build a flat v2 ToolRegistry containing all 20 core tools plus optional domain packs. */
export function createV2Registry(
  opts: {
    includeCad?: boolean;
    includeSim?: boolean;
    includeComments?: boolean;
    includeConnections?: boolean;
    includeShopping?: boolean;
    includeApp?: boolean;
  } = {},
): ToolRegistry {
  const defs: ToolDef[] = [
    ...V2_CORE_TOOLS,
    ...(opts.includeSim ? V2_SIM_TOOLS : []),
    ...(opts.includeCad ? V2_CAD_TOOLS : []),
    ...(opts.includeComments ? V2_COMMENTS_TOOLS : []),
    ...(opts.includeConnections ? V2_CONNECTIONS_TOOLS : []),
    ...(opts.includeShopping ? V2_SHOPPING_TOOLS : []),
    ...(opts.includeApp ? (appTools as unknown as ToolDef[]) : []),
  ];
  return new ToolRegistry(defs);
}

/** Compact Markdown tool cheat-sheet for v2 agent context files (`.fabdesk/agent-context.md`). */
export function v2ToolsMarkdown(registry: ToolRegistry = createV2Registry()): string {
  const rows = registry.list().map((def) => `| \`${def.name}\` | ${def.title} |`);
  return [
    "## Fabdesk v2 MCP tools (all loaded from turn 0)",
    "| Tool | Purpose |",
    "| --- | --- |",
    ...rows,
  ].join("\n");
}
