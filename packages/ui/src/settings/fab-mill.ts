/** View model for the PCB milling add-on (fab_mill) card; pure so every state is unit-tested. */
import type { FabMillState } from "@fabdesk/protocol";

export type FabMillAction = "install" | "reinstall" | "launch" | "open" | "stop" | "uninstall";
export type FabMillTone = "success" | "warning" | "danger" | "neutral" | "accent";

export interface FabMillView {
  label: string;
  tone: FabMillTone;
  busy: boolean;
  /** Buttons to show, in order; the first is the primary action. */
  actions: FabMillAction[];
  /** null when there is no progress bar; `fraction` null for an indeterminate bar. */
  progress: { fraction: number | null; text: string } | null;
}

const BUSY = new Set<FabMillState["status"]>(["checking", "downloading", "verifying", "starting", "stopping", "uninstalling"]);

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function shortSha(sha: string): string {
  return sha.slice(0, 12);
}

export function targetLabel(target: string): string {
  if (target === "portable") return "Portable (runs with Bun)";
  const [os, arch] = target.split("-");
  const name = os === "darwin" ? "macOS" : os === "linux" ? "Linux" : os === "win32" ? "Windows" : os;
  return `${name} ${arch === "arm64" ? "ARM64" : arch === "x64" ? "x64" : arch}`;
}

export function fabMillView(state: FabMillState): FabMillView {
  const busy = BUSY.has(state.status);
  switch (state.status) {
    case "not_installed":
      return { label: "Not installed", tone: "neutral", busy, actions: ["install"], progress: null };
    case "checking":
      return { label: "Checking GitHub Releases…", tone: "warning", busy, actions: [], progress: { fraction: null, text: "Reading the release manifest" } };
    case "downloading": {
      const p = state.progress;
      const fraction = p && p.total > 0 ? Math.min(1, p.received / p.total) : null;
      return {
        label: "Downloading",
        tone: "warning",
        busy,
        actions: [],
        progress: {
          fraction,
          text: p ? `${formatBytes(p.received)} of ${formatBytes(p.total)}${fraction !== null ? ` · ${Math.round(fraction * 100)}%` : ""}` : "Starting download",
        },
      };
    }
    case "verifying":
      return { label: "Verifying", tone: "warning", busy, actions: [], progress: { fraction: null, text: "Checking SHA-256 and unpacking safely" } };
    case "installed":
      return { label: "Installed", tone: "success", busy, actions: ["launch", "reinstall", "uninstall"], progress: null };
    case "starting":
      return { label: "Starting…", tone: "warning", busy, actions: [], progress: { fraction: null, text: "Waiting for /bridge/health" } };
    case "running":
      return { label: "Running", tone: "accent", busy, actions: ["open", "stop"], progress: null };
    case "stopping":
      return { label: "Stopping…", tone: "warning", busy, actions: [], progress: null };
    case "uninstalling":
      return { label: "Uninstalling…", tone: "warning", busy, actions: [], progress: null };
    case "error":
      return {
        label: "Needs attention",
        tone: "danger",
        busy,
        actions: state.installed ? ["launch", "reinstall", "uninstall"] : ["install"],
        progress: null,
      };
  }
}

export function actionLabel(action: FabMillAction): string {
  switch (action) {
    case "install":
      return "Install from GitHub";
    case "reinstall":
      return "Check for update";
    case "launch":
      return "Launch";
    case "open":
      return "Open";
    case "stop":
      return "Stop";
    case "uninstall":
      return "Uninstall";
  }
}
