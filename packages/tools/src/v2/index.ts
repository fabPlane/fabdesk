import { z } from "zod/v4";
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
import { conciseTool } from "./tool-help";
import { v2InspectTools } from "./inspect";
import { v2CheckTools } from "./check";
import { v2PartsTools } from "./parts";
import { v2AuthorTools } from "./author";
import { v2PcbTools } from "./pcb";
import { v2RouteTools } from "./route";
import { engine_setup } from "./engine-setup";
import { v2PythonTools } from "./python";
import { v2DeliverTools } from "./deliver";
import { V2_CAD_TOOLS, V2_CAM_TOOLS, V2_SIM_TOOLS } from "./domains";
import { V2_COMMENTS_TOOLS, V2_CONNECTIONS_TOOLS, V2_SHOPPING_TOOLS } from "./workspace";
import {
  read_guide,
  V2_INSTRUCTIONS,
  REVIEW_INSTRUCTIONS,
  GUIDE_TOPICS,
  buildWorkflowGuide,
  formatWorkflowGuide,
  renderSharedAgentGuidance,
  renderClientOnboarding,
  CLIENT_ONBOARDING_TARGETS,
} from "./guidance";

export {
  V2_CAD_TOOLS,
  V2_CAM_TOOLS,
  V2_SIM_TOOLS,
  V2_COMMENTS_TOOLS,
  V2_CONNECTIONS_TOOLS,
  V2_SHOPPING_TOOLS,
  V2_INSTRUCTIONS,
  REVIEW_INSTRUCTIONS,
  GUIDE_TOPICS,
  read_guide,
  buildWorkflowGuide,
  formatWorkflowGuide,
  renderSharedAgentGuidance,
  renderClientOnboarding,
  CLIENT_ONBOARDING_TARGETS,
};
export type {
  GuideTopic,
  GuideDomain,
  GuideToolLink,
  GuideProtectionState,
  GuideRuntimeSnapshot,
  WorkflowGuideResult,
  ClientOnboardingTarget,
} from "./guidance";
export * from "./inspect";
export * from "./check";
export * from "./parts";
export * from "./author";
export * from "./pcb";
export * from "./route";
export * from "./engine-setup";
export * from "./python";
export * from "./deliver";
export * from "./workspace";

function asV2Core(def: unknown): ToolDef {
  return { ...(def as ToolDef), toolset: "core" };
}

export const V2_CORE_TOOLS: readonly ToolDef[] = [
  // Inspect, Guide & Verify
  ...v2InspectTools.map(asV2Core),
  asV2Core(read_guide),
  ...v2CheckTools.map(asV2Core),
  // Parts & Authoring (5 — equal choice of schematic_edit & circuit_build)
  ...v2PartsTools.map(asV2Core),
  ...v2AuthorTools.map(asV2Core),
  // Direct PCB Layout, Copper, ECO & Silkscreen (5)
  ...v2PcbTools.map(asV2Core),
  // Unified Routing, Engine Setup, Engineering Python & Durable Jobs (5)
  ...v2RouteTools.map(asV2Core),
  asV2Core(engine_setup),
  ...v2PythonTools.map(asV2Core),
  // Render, Export & Revision History (3)
  ...v2DeliverTools.map(asV2Core),
];

export const V2_CORE_TOOL_NAMES: readonly string[] = V2_CORE_TOOLS.map((t) => t.name);

/** True: the flat direct-engine v2 MCP surface is the default agent surface (CP4). */
export function isMcpV2Enabled(_env: NodeJS.ProcessEnv = process.env): boolean {
  return true;
}

function stripLongDesc(field: z.ZodType, name: string): z.ZodType {
  if (/lock|approv/i.test(name)) return field;
  let current: z.ZodType = field;
  // Preserve the original checks and defaults when shortening nested array fields.
  if (field instanceof z.ZodOptional || field instanceof z.ZodDefault) {
    const innerType = stripLongDesc(field.def.innerType as z.ZodType, name);
    if (innerType !== field.def.innerType) current = z.clone(field, { ...field.def, innerType });
  } else if (field instanceof z.ZodArray) {
    const element = stripLongDesc(field.element as z.ZodType, name);
    if (element !== field.element) current = z.clone(field, { ...field.def, element });
  } else if (field instanceof z.ZodObject) {
    const shape = { ...field.shape };
    let changed = false;
    for (const key of Object.keys(shape)) {
      const short = stripLongDesc(shape[key], key);
      if (short !== shape[key]) changed = true;
      shape[key] = short;
    }
    if (changed) current = z.clone(field, { ...field.def, shape });
  }
  if ((current.description?.length ?? 0) > 32) {
    current = z.clone(current, current.def);
  }
  return current;
}

// Keep the full definitions for project_status help. Both discovery modes expose
// identical constraints, with longer field prose available through tool.field.
const discoveryTools = V2_CORE_TOOLS.map((def) => ({
  ...def,
  inputSchema: Object.fromEntries(
    Object.entries(def.inputSchema).map(([name, field]) => [
      name,
      field instanceof z.ZodType ? stripLongDesc(field, name) : field,
    ]),
  ),
}));

/** Build a flat v2 ToolRegistry containing all 19 core tools plus optional domain packs. */
export function createV2Registry(
  opts: {
    compact?: boolean;
    workspace?: boolean;
    includeCad?: boolean;
    includeSim?: boolean;
    includeCam?: boolean;
    includeComments?: boolean;
    includeConnections?: boolean;
    includeShopping?: boolean;
    includeApp?: boolean;
  } = {},
): ToolRegistry {
  const defs: ToolDef[] = [
    ...(opts.compact ? discoveryTools.map(conciseTool) : discoveryTools),
    ...(opts.workspace ? [asV2Core(request_project_creation)] : []),
    ...(opts.includeSim ? V2_SIM_TOOLS : []),
    ...(opts.includeCad ? V2_CAD_TOOLS : []),
    ...(opts.includeCam ? V2_CAM_TOOLS : []),
    ...(opts.includeComments ? V2_COMMENTS_TOOLS : []),
    ...(opts.includeConnections ? V2_CONNECTIONS_TOOLS : []),
    ...(opts.includeShopping ? V2_SHOPPING_TOOLS : []),
    ...(opts.includeApp ? (appTools as unknown as ToolDef[]) : []),
  ];
  return new ToolRegistry(defs);
}

/** The MCP client already lists tools and typed inputs. Emit only the shared concise guidance. */
export function v2ToolsMarkdown(_registry?: ToolRegistry, mcpServerName = "fabdesk"): string {
  return `## Fabdesk v2 MCP tools\n${renderSharedAgentGuidance(mcpServerName)}`;
}
