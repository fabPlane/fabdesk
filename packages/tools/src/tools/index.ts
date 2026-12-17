/**
 * UI / Desktop / Mobile / CLI HTTP RPC tool registry (`createUiToolRegistry`).
 *
 * Agent MCP sessions use the flat direct-engine v2 registry (`createV2Registry` in `../v2/index.ts`).
 * This registry is strictly for Desktop UI HTTP routes (`toolRoutes()`), MCP Apps (`UI_CALLABLE_TOOLS`),
 * mobile/client-core actions, `artifact-cli`, and opt-in Electron QA tools (`app_*`).
 */
import { ToolRegistry, type ToolDef } from "../registry";
import { V2_CORE_TOOLS } from "../v2/index";
import { componentStudio } from "./component-studio";
import { appTools } from "./app";
import { boardDiffTools } from "./board-diff";
import { boardWorkspaceTools } from "./board-workspace";
import { bom_read } from "./bom";
import { cadTools } from "./cad";
import { commentTools } from "./comments";
import { coreTools } from "./core";
import { exportTools } from "./export";
import { nativeEditTools } from "./native-edit";
import { pcbTools } from "./pcb";
import { projectTools } from "./project";
import { releaseTools } from "./release";
import { render_publish } from "./render-publish";
import { renderTools } from "./render";
import { routeTools } from "./route";
import { schematicTools } from "./schematic";
import { shoppingTools } from "./shopping";
import { simTools } from "./sim";
import { spatialTools } from "./spatial";
import { verifyTools } from "./verify";

const uiBaseTools: ReadonlyArray<ToolDef> = [
  ...coreTools,
  componentStudio,
  render_publish,
  ...projectTools,
  bom_read,
  ...commentTools,
  ...boardWorkspaceTools,
  ...spatialTools,
  ...nativeEditTools,
  ...schematicTools,
  ...pcbTools,
  ...routeTools,
  ...boardDiffTools,
  ...verifyTools,
  ...releaseTools,
  ...renderTools,
  ...exportTools,
  ...simTools,
  ...appTools,
  ...shoppingTools,
  ...cadTools,
] as unknown as ReadonlyArray<ToolDef>;

const uiBaseNames = new Set(uiBaseTools.map((tool) => tool.name));

/**
 * All Desktop UI / Mobile / CLI HTTP RPC tools plus non-colliding v2 tools (for `fabpcb tool call`).
 * Never used directly as an agent MCP surface — agent sessions always use `createV2Registry()`.
 */
export const uiTools: ReadonlyArray<ToolDef> = [
  ...uiBaseTools,
  ...V2_CORE_TOOLS.filter((tool) => !uiBaseNames.has(tool.name)),
];

export const allTools: ReadonlyArray<ToolDef> = uiTools;

/** Build the UI / HTTP / MCP-Apps RPC registry, decoupled from the agent MCP surface. */
export function createUiToolRegistry(): ToolRegistry {
  return new ToolRegistry(uiTools);
}

/** Alias of `createUiToolRegistry()` for HTTP `toolRoutes()` and legacy internal callers. */
export function createRegistry(opts: { channel?: "public" | "internal" } = {}): ToolRegistry {
  void opts;
  return createUiToolRegistry();
}

export * from "./core";
export * from "./project";
export * from "./comments";
export * from "./parts";
export * from "./schematic";
export * from "./pcb";
export * from "./route";
export { savedHierarchyRevision, type SavedSheetRef } from "./project-status-evidence";
export * from "./board-diff";
export * from "./board-workspace";
export * from "./native-edit";
export * from "./release";
export * from "./verify";
export * from "./board-check";
export * from "./render";
export * from "./export";
export * from "./silk-art";
export * from "./sim";
export * from "./app";
export * from "./shopping";
export * from "./cad";
export * from "./spatial";
export * from "./render-publish";
