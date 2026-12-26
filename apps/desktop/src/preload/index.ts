// Exposes `window.__SENTRY_IPC__` so renderer Sentry events reach the main process (docs/sentry.md).
import "@sentry/electron/preload";
import { contextBridge, ipcRenderer, webFrame } from "electron";
import type { FabMillState, RemoteMillJobAction, AddPrinter, AddPrintServer, PrinterAction, PrintersState, SentFile, RemoteMillsState } from "@fabdesk/protocol";

// Literal copies of FAB_MILL_CHANNELS: the sandboxed preload imports nothing at runtime but electron.
const FAB_MILL = {
  state: "fabdesk:fab-mill-state",
  install: "fabdesk:fab-mill-install",
  uninstall: "fabdesk:fab-mill-uninstall",
  start: "fabdesk:fab-mill-start",
  stop: "fabdesk:fab-mill-stop",
  changed: "fabdesk:fab-mill-changed",
} as const;

// Likewise REMOTE_MILL_CHANNELS.
const PRINTERS = {
  state: "fabdesk:printers-state",
  add: "fabdesk:printers-add",
  addServer: "fabdesk:printers-add-server",
  rename: "fabdesk:printers-rename",
  remove: "fabdesk:printers-remove",
  act: "fabdesk:printers-act",
  sendFile: "fabdesk:printers-send-file",
  changed: "fabdesk:printers-changed",
} as const;

const REMOTE_MILL = {
  state: "fabdesk:remote-mill-state",
  add: "fabdesk:remote-mill-add",
  rename: "fabdesk:remote-mill-rename",
  remove: "fabdesk:remote-mill-remove",
  sendJob: "fabdesk:remote-mill-send-job",
  jobAction: "fabdesk:remote-mill-job-action",
  discovery: "fabdesk:remote-mill-discovery",
  ask: "fabdesk:remote-mill-ask",
  stopAsking: "fabdesk:remote-mill-stop-asking",
  changed: "fabdesk:remote-mill-changed",
} as const;

export interface PickFileOptions {
  multiple?: boolean;
  filters?: Array<{ name: string; extensions: string[] }>;
}

const api = {
  platform: process.platform,
  copyText: (text: string): Promise<void> => ipcRenderer.invoke("fabdesk:copy-text", text),
  nativeSpeech: {
    status: (language: string) => ipcRenderer.invoke("fabdesk:speech-status", language),
    prepare: (language: string, id: string) => ipcRenderer.invoke("fabdesk:speech-prepare", language, id),
    transcribe: (request: { id: string; audio: ArrayBuffer; language: string }) => ipcRenderer.invoke("fabdesk:speech-transcribe", request),
    cancel: (id: string) => ipcRenderer.invoke("fabdesk:speech-cancel", id),
  },
  /** Read-only zoom value so Windows toolbar icons can match native caption sizing. */
  getZoomFactor: () => webFrame.getZoomFactor(),
  cadRuntimeState: () => ipcRenderer.invoke("fabdesk:cad-runtime-state"),
  reconnectCadRuntime: () => ipcRenderer.invoke("fabdesk:reconnect-cad-runtime"),
  prepareCadRuntime: () => ipcRenderer.invoke("fabdesk:prepare-cad-runtime"),
  downloadCadRuntime: () => ipcRenderer.invoke("fabdesk:download-cad-runtime"),
  deferCadRuntime: () => ipcRenderer.invoke("fabdesk:defer-cad-runtime"),
  cancelCadRuntime: () => ipcRenderer.invoke("fabdesk:cancel-cad-runtime"),
  /** PCB milling add-on (fab_mill): no arguments cross IPC; main owns every URL, path and checksum. */
  fabMill: {
    getStatus: (): Promise<FabMillState> => ipcRenderer.invoke(FAB_MILL.state),
    install: (): Promise<FabMillState> => ipcRenderer.invoke(FAB_MILL.install),
    uninstall: (): Promise<FabMillState> => ipcRenderer.invoke(FAB_MILL.uninstall),
    start: (): Promise<FabMillState> => ipcRenderer.invoke(FAB_MILL.start),
    stop: (): Promise<FabMillState> => ipcRenderer.invoke(FAB_MILL.stop),
    onState: (cb: (state: FabMillState) => void) => {
      const listener = (_e: unknown, state: unknown) => {
        if (state && typeof state === "object") cb(state as FabMillState);
      };
      ipcRenderer.on(FAB_MILL.changed, listener);
      return () => ipcRenderer.removeListener(FAB_MILL.changed, listener);
    },
  },
  /** 3D printers, directly or through Bambuddy. Access codes and API keys go to main and never come back. */
  printers: {
    getState: (): Promise<PrintersState> => ipcRenderer.invoke(PRINTERS.state),
    add: (printer: AddPrinter): Promise<PrintersState> => ipcRenderer.invoke(PRINTERS.add, printer),
    addServer: (server: AddPrintServer): Promise<PrintersState> => ipcRenderer.invoke(PRINTERS.addServer, server),
    rename: (id: string, name: string): Promise<PrintersState> => ipcRenderer.invoke(PRINTERS.rename, id, name),
    remove: (id: string): Promise<PrintersState> => ipcRenderer.invoke(PRINTERS.remove, id),
    act: (id: string, action: PrinterAction): Promise<PrintersState> => ipcRenderer.invoke(PRINTERS.act, id, action),
    sendFile: (id: string): Promise<SentFile> => ipcRenderer.invoke(PRINTERS.sendFile, id),
    onState: (cb: (state: PrintersState) => void): (() => void) => {
      const listener = (_e: unknown, state: PrintersState) => cb(state);
      ipcRenderer.on(PRINTERS.changed, listener);
      return () => ipcRenderer.removeListener(PRINTERS.changed, listener);
    },
  },
  /** fab_mill job servers on other computers. Tokens stay in main; files are picked there too. */
  remoteMills: {
    getState: (): Promise<RemoteMillsState> => ipcRenderer.invoke(REMOTE_MILL.state),
    add: (link: string): Promise<RemoteMillsState> => ipcRenderer.invoke(REMOTE_MILL.add, link),
    rename: (id: string, name: string): Promise<RemoteMillsState> => ipcRenderer.invoke(REMOTE_MILL.rename, id, name),
    remove: (id: string): Promise<RemoteMillsState> => ipcRenderer.invoke(REMOTE_MILL.remove, id),
    sendJob: (id: string): Promise<RemoteMillsState> => ipcRenderer.invoke(REMOTE_MILL.sendJob, id),
    jobAction: (id: string, jobId: string, action: RemoteMillJobAction): Promise<RemoteMillsState> =>
      ipcRenderer.invoke(REMOTE_MILL.jobAction, id, jobId, action),
    setDiscovery: (enabled: boolean): Promise<RemoteMillsState> => ipcRenderer.invoke(REMOTE_MILL.discovery, enabled),
    ask: (foundId: string): Promise<RemoteMillsState> => ipcRenderer.invoke(REMOTE_MILL.ask, foundId),
    stopAsking: (): Promise<RemoteMillsState> => ipcRenderer.invoke(REMOTE_MILL.stopAsking),
    onState: (cb: (state: RemoteMillsState) => void) => {
      const listener = (_e: unknown, state: unknown) => {
        if (state && typeof state === "object") cb(state as RemoteMillsState);
      };
      ipcRenderer.on(REMOTE_MILL.changed, listener);
      return () => ipcRenderer.removeListener(REMOTE_MILL.changed, listener);
    },
  },
  /** Main passes `--fabdesk-error-reporting` when its Sentry client is active. */
  errorReporting: process.argv.includes("--fabdesk-error-reporting"),
  /** `FABDESK_SENTRY_TEST=1` in main: the renderer sends one handled test event on startup. */
  sentryTest: process.argv.includes("--fabdesk-sentry-test"),
  /** Main passes `--fabdesk-automation` when the app automation bridge is on (dev / FABDESK_AUTOMATION=1). */
  automationEnabled: process.argv.includes("--fabdesk-automation"),
  /** Main passes `--fabdesk-dev-build` for the isolated fabPlane Dev profile. */
  devBuild: process.argv.includes("--fabdesk-dev-build"),
  setTheme: (themeId: string | null) => ipcRenderer.invoke("fabdesk:set-theme", themeId),
  setErrorReporting: (enabled: boolean) =>
    ipcRenderer.invoke("fabdesk:set-error-reporting", enabled),
  setSentryUser: (user: { id: string; username?: string } | null) =>
    ipcRenderer.invoke("fabdesk:set-sentry-user", user),
  coreInfo: () => ipcRenderer.invoke("fabdesk:core-info"),
  /** Pop the File / Edit / View / Window menu at window coordinates (Windows/Linux top-bar menu button). */
  showAppMenu: (pos: { x: number; y: number }) => ipcRenderer.invoke("fabdesk:show-app-menu", pos),
  onMenu: (cb: (command: string) => void) => {
    const listener = (_e: unknown, command: unknown) => {
      if (typeof command === "string") cb(command);
    };
    ipcRenderer.on("fabdesk:menu", listener);
    return () => ipcRenderer.removeListener("fabdesk:menu", listener);
  },
  restartCore: () => ipcRenderer.invoke("fabdesk:core-restart"),
  onCoreStatus: (cb: (info: unknown) => void) => {
    const listener = (_e: unknown, info: unknown) => cb(info);
    ipcRenderer.on("fabdesk:core-status", listener);
    return () => ipcRenderer.removeListener("fabdesk:core-status", listener);
  },
  openExternal: (url: string) => ipcRenderer.invoke("fabdesk:open-external", url),
  openPath: (path: string) => ipcRenderer.invoke("fabdesk:open-path", path),
  openLogs: () => ipcRenderer.invoke("fabdesk:open-logs"),
  pickDirectory: () => ipcRenderer.invoke("fabdesk:pick-directory"),
  pickFile: (opts?: PickFileOptions) => ipcRenderer.invoke("fabdesk:pick-file", opts ?? {}),
  localAuthAllowed: () => ipcRenderer.invoke("fabdesk:local-auth-allowed"),
  setLocalAuth: (enabled: boolean) => ipcRenderer.invoke("fabdesk:set-local-auth", enabled),
  updateStatus: () => ipcRenderer.invoke("fabdesk:update-status"),
  checkForUpdates: () => ipcRenderer.invoke("fabdesk:check-updates"),
  onUpdateStatus: (cb: (result: unknown) => void) => {
    const listener = (_e: unknown, result: unknown) => cb(result);
    ipcRenderer.on("fabdesk:update-status", listener);
    return () => ipcRenderer.removeListener("fabdesk:update-status", listener);
  },
  updateDownloadState: () => ipcRenderer.invoke("fabdesk:update-download-state"),
  downloadUpdate: () => ipcRenderer.invoke("fabdesk:download-update"),
  cancelUpdateDownload: () => ipcRenderer.invoke("fabdesk:cancel-update-download"),
  openUpdate: () => ipcRenderer.invoke("fabdesk:open-update"),
  onUpdateDownload: (cb: (state: unknown) => void) => {
    const listener = (_e: unknown, state: unknown) => cb(state);
    ipcRenderer.on("fabdesk:update-download", listener);
    return () => ipcRenderer.removeListener("fabdesk:update-download", listener);
  },
  pendingOpenSharedProject: () => ipcRenderer.invoke("fabdesk:pending-open-shared-project") as Promise<import("@fabdesk/protocol").OpenSharedProjectIntent | null>,
  onOpenSharedProject: (cb: () => void) => {
    const listener = () => cb();
    ipcRenderer.on("fabdesk:open-shared-project", listener);
    return () => ipcRenderer.removeListener("fabdesk:open-shared-project", listener);
  },
  pendingOpenCatalog: () =>
    ipcRenderer.invoke("fabdesk:pending-open-catalog") as Promise<{ catalogId: string; remix: boolean } | null>,
  onOpenCatalog: (cb: (intent: { catalogId: string; remix: boolean }) => void) => {
    const listener = (_e: unknown, intent: unknown) => {
      if (!intent || typeof intent !== "object") return;
      const rec = intent as { catalogId?: unknown; remix?: unknown };
      if (typeof rec.catalogId === "string") cb({ catalogId: rec.catalogId, remix: rec.remix === true });
    };
    ipcRenderer.on("fabdesk:open-catalog", listener);
    return () => ipcRenderer.removeListener("fabdesk:open-catalog", listener);
  },
};

export type FabdeskBridge = typeof api;

contextBridge.exposeInMainWorld("fabdesk", api);
