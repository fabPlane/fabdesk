import {
  ActionFeedback,
  applyThemeId,
  assemblySelectionState,
  browserHost,
  Button,
  captureAssemblySelection,
  CoreClient,
  CoreHttpError,
  CoreStatusScreen,
  CreateProjectDialog,
  Dialog,
  FabdeskApp,
  SharedProjectDialog,
  TeamProjectsDialog,
  themeFromPreference,
  useAuthStore,
  useCoreClient,
  useSettings,
  useUiStore,
  type CoreInfo,
  type HostAdapter,
} from "@fabdesk/ui";
import { OpenSharedProjectIntent, ProjectBoardSources, ReleaseNotes, type OpenLocalBoardIntent, type OpenGitHubBoardIntent } from "@fabdesk/protocol";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { sentryUserFromAuth } from "../shared/sentry-user";
import { disableRendererSentry, setRendererSentryUser, sentryEnabled, Sentry } from "./sentry";
import { startWebMcp } from "./webmcp";

function reportAction({ action, reason, repeat }: { action: string; reason: string; repeat: boolean }) {
  if (!sentryEnabled) return;
  try {
    Sentry.captureEvent({
      // Sentry deduplicates consecutive messages even when their tags differ.
      // Keep the same fingerprint so the repeat still belongs to the same issue.
      message: `Desktop action failed${repeat ? " again" : ""}: ${action} (${reason})`,
      level: "warning",
      fingerprint: ["desktop-action", action, reason],
      tags: { desktop_action: action, failure_reason: reason, repeated: String(repeat) },
    });
  } catch { /* A reporting failure must not interrupt the UI. */ }
}

const bridge = window.fabdesk;

/** Applies the persisted Appearance theme even on the core-status screen (no CoreProvider yet). */
function ThemeSync() {
  const stored = useUiStore((s) => s.themeId);
  useEffect(() => {
    applyThemeId(stored ?? themeFromPreference(undefined));
    void bridge?.setTheme(stored);
  }, [stored]);
  return null;
}

/**
 * Notes baked in at build time; the same text fabplane.com shows for this release. Read lazily:
 * Vite dev serves `define` values as globals that may be set after this module first runs.
 */
let cachedNotes: ReleaseNotes | undefined;
function withReleaseNotes(base: HostAdapter): HostAdapter {
  return Object.defineProperty({ ...base }, "releaseNotes", {
    enumerable: true,
    get(): ReleaseNotes | undefined {
      if (cachedNotes) return cachedNotes;
      const raw = typeof __FABDESK_RELEASE_NOTES__ === "undefined" ? null : __FABDESK_RELEASE_NOTES__;
      const parsed = ReleaseNotes.safeParse(raw);
      cachedNotes = parsed.success ? parsed.data : undefined;
      return cachedNotes;
    },
  });
}

const host: HostAdapter = withReleaseNotes(
  bridge
    ? {
        platform: bridge.platform,
        ...(bridge.platform === "darwin" ? { nativeSpeech: bridge.nativeSpeech } : {}),
        devBuild: bridge.devBuild,
        ...(typeof bridge.copyText === "function" ? { copyText: (text: string) => bridge.copyText(text) } : {}),
        openExternal: (url) => bridge.openExternal(url),
        openPath: (path) => bridge.openPath(path),
        ...(typeof bridge.pickDirectory === "function" ? { pickDirectory: () => bridge.pickDirectory() } : {}),
        pickFile: (opts) => bridge.pickFile(opts),
        localAuthAllowed: () => bridge.localAuthAllowed(),
        setLocalAuth: (enabled) => bridge.setLocalAuth(enabled),
        restartCore: () => bridge.restartCore(),
        showAppMenu: (pos) => bridge.showAppMenu(pos),
        onMenu: (cb) => bridge.onMenu(cb),
        openLogs: () => bridge.openLogs(),
        updateStatus: () => bridge.updateStatus(),
        checkForUpdates: () => bridge.checkForUpdates(),
        onUpdateStatus: (cb) => bridge.onUpdateStatus(cb),
        updateDownloadState: () => bridge.updateDownloadState(),
        downloadUpdate: () => bridge.downloadUpdate(),
        cancelUpdateDownload: () => bridge.cancelUpdateDownload(),
        openUpdate: () => bridge.openUpdate(),
        onUpdateDownload: (cb) => bridge.onUpdateDownload(cb),
      }
    : browserHost,
);

/** Without the Electron bridge (plain browser), read the daemon address from the query string. */
function webCoreInfo(): CoreInfo {
  const q = new URLSearchParams(location.search);
  const url = q.get("core");
  const token = q.get("token");
  return url && token
    ? { url, token, status: { state: "ready", attached: true } }
    : { url: null, token: null, status: { state: "crashed", message: "no core address: open with ?core=http://127.0.0.1:PORT&token=..." } };
}

/** Re-registers WebMCP tools when the client or the write-tools setting changes. */
function WebMcpBridge() {
  const client = useCoreClient();
  const settings = useSettings();
  const writeTools = settings.data?.webmcpWriteTools ?? false;
  useEffect(() => startWebMcp(client), [client, writeTools]);
  return null;
}

/** Mirrors the `errorReporting` setting into main (persisted opt-out) and stops the renderer client when off. */
function ErrorReportingBridge() {
  const settings = useSettings();
  const enabled = settings.data?.errorReporting;
  useEffect(() => {
    if (enabled === undefined) return;
    void bridge?.setErrorReporting(enabled);
    if (!enabled) void disableRendererSentry();
  }, [enabled]);
  // Sentry user = principal id + handle (never email) while signed in; cleared on logout.
  const auth = useAuthStore((s) => s.state);
  const user = sentryUserFromAuth(auth);
  const userKey = user ? `${user.id}\u0000${user.username ?? ""}` : "";
  useEffect(() => {
    setRendererSentryUser(user);
    void bridge?.setSentryUser(user);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userKey]);
  return null;
}

function OpenCatalogBridge() {
  const client = useCoreClient();
  const setActiveOpenSourceId = useUiStore((s) => s.setActiveOpenSourceId);
  const setSidebarListTab = useUiStore((s) => s.setSidebarListTab);
  const setActiveProject = useUiStore((s) => s.setActiveProject);
  const setActiveThread = useUiStore((s) => s.setActiveThread);
  const setBoardOpen = useUiStore((s) => s.setBoardOpen);
  const setBoardTab = useUiStore((s) => s.setBoardTab);
  const focusComposer = useUiStore((s) => s.focusComposer);
  useEffect(() => {
    if (!bridge?.onOpenCatalog) return;
    const open = (intent: { catalogId: string; remix: boolean }) => {
      if (intent.remix) {
        void client
          .remixOpenSource(intent.catalogId)
          .then((result) => {
            setActiveProject(result.project.id);
            setActiveThread(null);
            setActiveOpenSourceId(null);
            setSidebarListTab("projects");
            setBoardTab("pcb");
            setBoardOpen(true);
            focusComposer();
          })
          .catch(() => {
            setSidebarListTab("open_source");
            setActiveOpenSourceId(intent.catalogId);
          });
        return;
      }
      setSidebarListTab("open_source");
      setActiveOpenSourceId(intent.catalogId);
    };
    void bridge.pendingOpenCatalog?.().then((intent) => {
      if (intent) open(intent);
    });
    return bridge.onOpenCatalog(open);
  }, [
    client,
    setActiveOpenSourceId,
    setSidebarListTab,
    setActiveProject,
    setActiveThread,
    setBoardOpen,
    setBoardTab,
    focusComposer,
  ]);
  return null;
}

function OpenSharedProjectBridge() {
  const [intent, setIntent] = useState<OpenSharedProjectIntent | null>(null);
  const close = useCallback(() => setIntent(null), []);
  useEffect(() => {
    let mounted = true;
    const take = () => {
      if (!mounted) return;
      void bridge?.pendingOpenSharedProject().then((pending) => {
        if (!mounted || !pending) return;
        const parsed = OpenSharedProjectIntent.safeParse(pending);
        if (parsed.success) setIntent(parsed.data);
      });
    };
    const unsubscribe = bridge?.onOpenSharedProject?.(take);
    queueMicrotask(take);
    return () => { mounted = false; unsubscribe?.(); };
  }, []);
  if (intent && "githubBoard" in intent) {
    return <OpenGitHubBoard key={JSON.stringify(intent)} intent={intent} onClose={close} />;
  }
  if (intent && "localBoard" in intent) {
    return <OpenLocalBoard intent={intent} onClose={close} />;
  }
  if (!intent) return null;
  return "projectId" in intent
    ? <TeamProjectsDialog key={intent.projectId} initialProjectId={intent.projectId} onClose={close} />
    : <SharedProjectDialog key={intent.shareId} shareId={intent.shareId} onClose={close} />;
}

function activateBoardProject(projectId: string, client: CoreClient): boolean {
  const ui = useUiStore.getState();
  if (ui.activeProjectId && ui.activeProjectId !== projectId) {
    const notes = ui.notesDrafts[JSON.stringify([client.baseUrl, ui.activeProjectId])];
    const hasUnfinishedWork = (notes && notes.content !== notes.base)
      || Object.values(ui.projectExitBlocks).some((block) => block.projectId === ui.activeProjectId);
    if (hasUnfinishedWork || !ui.goHome(client.baseUrl)) return false;
  }
  return ui.setActiveProject(projectId);
}

function OpenGitHubBoard({ intent, onClose }: { intent: OpenGitHubBoardIntent; onClose: () => void }) {
  const client = useCoreClient();
  const signedIn = useAuthStore((s) => s.state?.status === "signed_in");
  const local = intent.githubBoard.local;
  const localIntent = useMemo(() => local ? { localBoard: local } : null, [local]);
  const [tryLocal, setTryLocal] = useState(!!localIntent);
  const useRepository = useCallback(() => setTryLocal(false), []);
  const [imported, setImported] = useState(false);
  const [view, setView] = useState<{ kind: "import" } | { kind: "error"; message: string } | { kind: "preview"; svg: string } | null>(null);
  const onImported = useCallback(() => { setView(null); setImported(true); }, []);

  useEffect(() => {
    if (!signedIn || tryLocal) return;
    let canceled = false;
    void client.resolveGitHubBoard(intent).then((board) => {
      if (canceled) return;
      if (!board) {
        setView(imported ? { kind: "error", message: "The imported PCB could not be verified against Workspace." } : { kind: "import" });
      } else if (board.active && activateBoardProject(board.projectId, client)) {
        const ui = useUiStore.getState();
        ui.setAssemblyBoard(null);
        ui.setBoardTab("pcb");
        onClose();
      } else if (board.preview) {
        setView({ kind: "preview", svg: board.preview });
      } else {
        setView({ kind: "error", message: board.active
          ? "Finish your work in the current project, then open the board link again."
          : "The exact local PCB was found, but its preview could not be rendered." });
      }
    }).catch(() => {
      if (!canceled) setView({ kind: "error", message: "FabDesk could not verify this GitHub board." });
    });
    return () => { canceled = true; };
  }, [client, imported, intent, onClose, signedIn, tryLocal]);

  if (tryLocal && localIntent) return <OpenLocalBoard intent={localIntent} onClose={onClose} onUnavailable={useRepository} />;
  if (!signedIn || !view) return null;
  const { repository, commit, path } = intent.githubBoard;
  if (view.kind === "import") return <CreateProjectDialog onClose={onClose} onCreated={onImported}
    initialMode="github" initialUrl={`https://github.com/${repository}`} githubBoard={{ commit, path }} />;
  if (view.kind === "preview") return <Dialog open onClose={onClose} title={path} className="!w-[min(900px,90vw)]">
    <p className="mb-3 text-sm text-muted">PCB from Workspace · {commit.slice(0, 8)}</p>
    <img className="h-[60vh] w-full object-contain" alt="Exact local PCB preview" src={`data:image/svg+xml,${encodeURIComponent(view.svg)}`} />
  </Dialog>;
  return <Dialog open onClose={onClose} title="Could not open board">
    <p>{view.message}</p>
    <div className="mt-4 flex justify-end"><Button onClick={onClose}>Done</Button></div>
  </Dialog>;
}

function OpenLocalBoard({ intent, onClose, onUnavailable }: {
  intent: OpenLocalBoardIntent; onClose: () => void; onUnavailable?: () => void;
}) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const signedIn = useAuthStore((s) => s.state?.status === "signed_in");
  const [failure, setFailure] = useState<{ intent: OpenLocalBoardIntent; text: string } | null>(null);

  useEffect(() => {
    if (!signedIn) return;
    let canceled = false;
    const { projectId, instanceId, pcbSha256 } = intent.localBoard;
    const fail = (text: string) => setFailure({ intent, text });
    const unavailable = (text: string) => onUnavailable ? onUnavailable() : fail(text);

    void client.inspectBoardSources(projectId).then((result) => {
      if (canceled) return;
      const data = ProjectBoardSources.parse(result);
      const selection = captureAssemblySelection(data, instanceId);
      if (!selection || selection.projectId !== projectId || assemblySelectionState(data, selection) !== "owned") {
        unavailable("The board source is unavailable in this local project.");
        return;
      }
      const currentHash = data.sources.find((row) => row.source.id === selection.sourceId)?.pcbSha256;
      if (!currentHash) {
        unavailable("The local PCB is unavailable.");
        return;
      }
      if (currentHash !== pcbSha256) {
        unavailable("The local PCB has changed. Refresh the project in Project Workspace and try again.");
        return;
      }

      if (!activateBoardProject(projectId, client)) {
        fail("Finish your work in the current project, then open the board link again.");
        return;
      }
      const ui = useUiStore.getState();
      queryClient.setQueryData(["board-sources", projectId], data);
      ui.setAssemblyBoard(selection);
      ui.setBoardTab("pcb");
      onClose();
    }).catch((error: unknown) => {
      if (canceled) return;
      if (error instanceof CoreHttpError && error.status === 404) {
        unavailable("This project is unavailable in fabPlane’s local projects. Add the project to fabPlane, then try the board link again.");
      } else fail("fabPlane could not verify the local board source. Try opening the board from the project in fabPlane.");
    });

    return () => { canceled = true; };
  }, [client, intent, onClose, onUnavailable, queryClient, signedIn]);

  return signedIn && failure?.intent === intent ? <Dialog open onClose={onClose} title="Could not open board">
    <p>{failure.text}</p>
    <div className="mt-4 flex justify-end"><Button onClick={onClose}>Done</Button></div>
  </Dialog> : null;
}

export function App() {
  const [info, setInfo] = useState<CoreInfo | null>(null);
  useEffect(() => {
    if (!bridge) {
      setInfo(webCoreInfo());
      return;
    }
    let alive = true;
    bridge
      .coreInfo()
      .then((i) => {
        if (alive) setInfo(i);
      })
      .catch((e: unknown) => setInfo({ url: null, token: null, status: { state: "crashed", message: String(e) } }));
    const off = bridge.onCoreStatus((i) => {
      if (alive) setInfo(i);
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  const url = info?.url ?? null;
  const token = info?.token ?? null;
  const report = useMemo(() => {
    const seen = new Map<string, number>();
    return (action: string) => {
      if (!sentryEnabled) return;
      const time = Date.now();
      const previous = seen.get(action);
      if (previous !== undefined && time - previous < 60_000) return;
      seen.set(action, time);
      reportAction({ action, reason: "local", repeat: false });
    };
  }, []);
  const client = useMemo(() => (url && token ? new CoreClient({
    baseUrl: url, token,
    ...(sentryEnabled ? {
      onActionFailure: reportAction,
      onErrorReportingDisabled: () => {
        void bridge?.setErrorReporting(false);
        void disableRendererSentry();
      },
    } : {}),
  }) : null), [url, token]);
  // The automation API (dev / FABDESK_AUTOMATION=1) reads these; the token itself is never exposed.
  useEffect(() => {
    if (!bridge?.automationEnabled) return;
    window.__fabdeskRuntime = { client, coreInfo: info ? { url: info.url, token: null, status: info.status } : null };
  }, [client, info]);

  if (!client) {
    return (
      <>
        <ThemeSync />
        <CoreStatusScreen
          status={info?.status ?? null}
          onRestart={bridge ? () => void bridge.restartCore() : undefined}
          onOpenLogs={bridge ? () => void bridge.openLogs() : undefined}
          host={host}
        />
      </>
    );
  }
  return (
    <ActionFeedback.Provider value={report}>
      <FabdeskApp client={client} host={host} coreStatus={info?.status} onRestartCore={bridge ? () => void bridge.restartCore() : undefined}>
        <ThemeSync />
        <WebMcpBridge />
        <ErrorReportingBridge />
        <OpenCatalogBridge />
        <OpenSharedProjectBridge />
      </FabdeskApp>
    </ActionFeedback.Provider>
  );
}
