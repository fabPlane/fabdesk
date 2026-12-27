export { readPhotoReference } from "@fabdesk/board-art/photo-reference-cli";
export { compatibleBoardBytes } from "./board-format";
export * from "./registry";
export * from "./access-policy";
export * from "./readiness";
export * from "./mutation-kernel";
export * from "./kicad-locks";
export * from "./cam-reproducibility";
export * from "./verification-evidence";
export * from "./convergence-ledger";
export * from "./cad-kernel";
export * from "./services";
export * from "./fs";
export * from "./comments";
export * from "./board-history";
export * from "./part-links";
export * from "./tools/index";
export * from "./templates/viagrid-9055";
export * from "./adapters/mcp";
export * from "./adapters/http";
export * from "./adapters/agent-docs";
export * from "./frame-sink";
export * from "./tools/spatial";
export * from "./cloud/index";
export * from "./routers/index";
export * from "./adapters/mcp-apps";
export * from "./apps/dxf";

export * from "./assembly";
export * from "./project-bom";
export * from "./saved-schematic";
export { prepareProjectShare, inspectProjectStatus } from "./project-share";

export { prepareEditableBoard } from "./board-contributions";

export { capabilityScore } from "./capability-ranking";
export * from "./resources";
export * from "./board-state";
export * from "./durable";
export * from "./board-adopt";
export * from "./release-state";
export * from "./child-tasks";

export { visiblePublishedFile, publicationInProgress } from "./publication-visibility";

export { snapshotProjectDependencies } from "./project-dependencies";
export {
  V2_CORE_TOOLS,
  V2_CAD_TOOLS,
  V2_SIM_TOOLS,
  V2_COMMENTS_TOOLS,
  V2_CONNECTIONS_TOOLS,
  V2_SHOPPING_TOOLS,
  V2_CORE_TOOL_NAMES,
  V2_INSTRUCTIONS,
  REVIEW_INSTRUCTIONS,
  GUIDE_TOPICS,
  read_guide,
  engine_setup,
  python_info,
  python_exec,
  ensureEngineReadyWithConsent,
  buildWorkflowGuide,
  formatWorkflowGuide,
  renderSharedAgentGuidance,
  renderClientOnboarding,
  CLIENT_ONBOARDING_TARGETS,
  createV2Registry,
  isMcpV2Enabled,
  v2ToolsMarkdown,
  type EngineContinuationGuard,
  type EngineReadyReceipt,
  type GuideTopic,
  type GuideDomain,
  type GuideToolLink,
  type GuideProtectionState,
  type GuideRuntimeSnapshot,
  type WorkflowGuideResult,
  type ClientOnboardingTarget,
} from "./v2/index";
export { loadIntent as loadBoardIntent } from "./v2/intent";
export { inspectBoardFile } from "./v2/saved-board";
export { boardExperiment } from "./v2/experiment";
export { boardGeometry } from "@fabdesk/board-workflow";
export { retainTaskCheckpoint } from "./task-checkpoints";
export { savedBenchRevision } from "./bench";
