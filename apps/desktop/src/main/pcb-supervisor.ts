/**
 * Desktop re-export of the shared non-Electron PCB bridge supervisor (`@fabdesk/kicad/pcb-supervisor`).
 * Preserves existing desktop imports and installer verification entrypoints.
 */
export {
  availableLoopbackPort,
  bridgeIdentityMismatch,
  buildCombinedBridgeCommand,
  corePcbEnvironment,
  PcbSupervisor,
  probeBridgeHealth,
  resolvePcbBackend,
  type BridgeHealth,
  type PcbBackendCommand,
  type PcbBundleManifest,
} from "@fabdesk/kicad/pcb-supervisor";
