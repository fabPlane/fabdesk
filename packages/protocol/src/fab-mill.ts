/**
 * Optional PCB milling add-on (`fab_mill`, public at github.com/fabPlane/fabmill) installed on demand from GitHub
 * Releases. The renderer only ever sees this state; the repository, manifest URL, checksums and
 * install path are main-process policy and never renderer input.
 */
import { z } from "zod/v4";

export const FabMillStatus = z.enum([
  "not_installed",
  "checking",
  "downloading",
  "verifying",
  "installed",
  "starting",
  "running",
  "stopping",
  "uninstalling",
  "error",
]);
export type FabMillStatus = z.infer<typeof FabMillStatus>;

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);

/** What is on disk and passed verification (archive and entry SHA-256). */
export const FabMillInstalled = z.object({
  version: z.string(),
  tag: z.string(),
  commit: z.string(),
  /** `darwin-arm64`, `linux-x64`, … or `portable` (a Bun bundle). */
  target: z.string(),
  entry: z.string(),
  /** SHA-256 of the release archive, checked against `manifest.json`. */
  archiveSha256: Sha256,
  /** SHA-256 of the entry, checked against the archive's `addon.json`. */
  entrySha256: Sha256,
  installedAt: z.string(),
});
export type FabMillInstalled = z.infer<typeof FabMillInstalled>;

export const FabMillProgress = z.object({
  received: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export type FabMillProgress = z.infer<typeof FabMillProgress>;

export const FabMillRunning = z.object({
  /** Loopback URL of the fab_mill web GUI. */
  url: z.string(),
  /** Its embedded HTTP/SSE/MCP bridge (`<url>/bridge`). */
  bridgeUrl: z.string(),
  port: z.number().int().positive(),
  version: z.string(),
});
export type FabMillRunning = z.infer<typeof FabMillRunning>;

export const FabMillState = z.object({
  status: FabMillStatus,
  installed: FabMillInstalled.optional(),
  /** Release being installed (set while checking/downloading/verifying). */
  version: z.string().optional(),
  target: z.string().optional(),
  progress: FabMillProgress.optional(),
  running: FabMillRunning.optional(),
  message: z.string().optional(),
});
export type FabMillState = z.infer<typeof FabMillState>;

/** IPC channels; the push channel carries every state change (progress included). */
export const FAB_MILL_CHANNELS = {
  state: "fabdesk:fab-mill-state",
  install: "fabdesk:fab-mill-install",
  uninstall: "fabdesk:fab-mill-uninstall",
  start: "fabdesk:fab-mill-start",
  stop: "fabdesk:fab-mill-stop",
  changed: "fabdesk:fab-mill-changed",
} as const;

/** Preload surface (`window.fabdesk.fabMill`). Every call resolves to the new state. */
export interface FabMillBridge {
  getStatus(): Promise<FabMillState>;
  install(): Promise<FabMillState>;
  uninstall(): Promise<FabMillState>;
  start(): Promise<FabMillState>;
  stop(): Promise<FabMillState>;
  onState(cb: (state: FabMillState) => void): () => void;
}
