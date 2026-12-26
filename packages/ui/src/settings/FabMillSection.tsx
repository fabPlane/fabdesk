import type { FabMillBridge, FabMillState } from "@fabdesk/protocol";
import { useEffect, useState } from "react";
import { useCore } from "@fabdesk/client-core";
import { Badge, Button } from "../components/ui";
import { desktopRemoteMillsBridge, RemoteMillsCard } from "./RemoteMillsCard";
import { desktopPrintersBridge, PrintersCard } from "./PrintersCard";
import { actionLabel, fabMillView, shortSha, targetLabel, type FabMillAction } from "./fab-mill";

/** Where the add-on comes from; the main process enforces the same repository. */
export const FAB_MILL_SOURCE = "github.com/fabPlane/fabmill";

/** The desktop preload's fab_mill bridge; absent in the web and mobile hosts. */
export function desktopFabMillBridge(): FabMillBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { fabdesk?: { fabMill?: FabMillBridge } }).fabdesk?.fabMill;
}

/** Settings → Add-ons. The section only renders in the desktop app, where the bridge exists. */
export function AddonsSection() {
  const { host } = useCore();
  const bridge = desktopFabMillBridge();
  if (!bridge)
    return (
      <p className="text-xs leading-5 text-muted">
        Add-ons run as local programs and are available in the fabPlane desktop app.
      </p>
    );
  const remote = desktopRemoteMillsBridge();
  const printers = desktopPrintersBridge();
  return (
    <div className="space-y-3">
      <FabMillCard bridge={bridge} openExternal={(url) => void host.openExternal(url)} />
      {remote && <RemoteMillsCard bridge={remote} />}
      {printers && <PrintersCard bridge={printers} />}
    </div>
  );
}

export interface FabMillCardProps {
  bridge: FabMillBridge;
  openExternal?: (url: string) => void;
  /** Seed state (tests and screenshots); otherwise read from the bridge on mount. */
  initialState?: FabMillState;
  /** Show the embedded fab_mill GUI right away when it is running. */
  initialOpen?: boolean;
}

export function FabMillCard({ bridge, openExternal, initialState, initialOpen = false }: FabMillCardProps) {
  const [state, setState] = useState<FabMillState | null>(initialState ?? null);
  const [embedded, setEmbedded] = useState(initialOpen);
  /** The embedded GUI over nearly the whole window; the Settings column is too narrow for CAM work. */
  const [expanded, setExpanded] = useState(false);
  const [callError, setCallError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const off = bridge.onState((next) => {
      if (active) setState(next);
    });
    void bridge.getStatus().then(
      (next) => active && setState(next),
      (e: unknown) => active && setCallError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      active = false;
      off();
    };
  }, [bridge]);

  useEffect(() => {
    if (state?.status !== "running") setEmbedded(false);
  }, [state?.status]);

  useEffect(() => {
    if (!embedded) setExpanded(false);
  }, [embedded]);

  // Escape shrinks it. The Settings dialog behind ignores the key because it is not the top dialog.
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setExpanded(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [expanded]);

  const run = (action: FabMillAction) => {
    if (action === "open") {
      setEmbedded(true);
      return;
    }
    setCallError(null);
    const call =
      action === "install" || action === "reinstall"
        ? bridge.install()
        : action === "launch"
          ? bridge.start()
          : action === "stop"
            ? bridge.stop()
            : bridge.uninstall();
    void call.then(
      (next) => {
        setState(next);
        if (action === "launch" && next.status === "running") setEmbedded(true);
      },
      (e: unknown) => setCallError(e instanceof Error ? e.message : String(e)),
    );
  };

  const view = state ? fabMillView(state) : null;
  const installed = state?.installed;
  const running = state?.status === "running" ? state.running : undefined;

  return (
    <div className="space-y-3" data-testid="fab-mill-addon" data-status={state?.status ?? "loading"}>
      <p className="text-xs leading-5 text-muted">
        Optional add-ons are separate programs fabPlane downloads only when you ask. Each download is
        checked against the release&apos;s SHA-256 manifest before anything is unpacked, and the program
        is checked again every time it starts.
      </p>
      <div className="rounded-lg border border-border p-3">
        <div className="mb-1 flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium">PCB Milling (fab_mill)</span>
          {view ? <Badge tone={view.tone}>{view.label}</Badge> : <Badge>Loading…</Badge>}
          {installed && <Badge tone="neutral">v{installed.version}</Badge>}
        </div>
        <p className="text-xs leading-5 text-muted">
          Turn Gerber and drill files into isolation-milling, drilling and outline toolpaths, preview them in
          a simulation, and drive a desktop PCB mill. Runs locally on this computer at 127.0.0.1, with an
          HTTP/SSE/MCP bridge that agents can use.
        </p>
        <p className="mt-1 text-[11px] leading-5 text-muted" data-testid="fab-mill-source">
          Source: <code className="font-mono">{FAB_MILL_SOURCE}</code> (open source, public releases; no sign-in needed)
        </p>

        {installed && (
          <dl className="mt-2 grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-[11px] leading-5" data-testid="fab-mill-installed">
            <dt className="text-muted">Version</dt>
            <dd>
              {installed.version} <span className="text-muted">({installed.tag}, {installed.commit.slice(0, 7)})</span>
            </dd>
            <dt className="text-muted">Build</dt>
            <dd>{targetLabel(installed.target)}</dd>
            <dt className="text-muted">Archive SHA-256</dt>
            <dd className="flex items-center gap-1.5">
              <code className="font-mono">{shortSha(installed.archiveSha256)}…</code>
              <Badge tone="success">verified</Badge>
            </dd>
            <dt className="text-muted">Entry SHA-256</dt>
            <dd className="flex items-center gap-1.5">
              <code className="font-mono">{shortSha(installed.entrySha256)}…</code>
              <Badge tone="success">verified</Badge>
            </dd>
            <dt className="text-muted">Installed</dt>
            <dd>{new Date(installed.installedAt).toLocaleString()}</dd>
          </dl>
        )}

        {state && !installed && (state.version || state.target) && (
          <div className="mt-2 text-[11px] text-muted">
            {state.version ? `Release ${state.version}` : ""}
            {state.version && state.target ? " · " : ""}
            {state.target ? targetLabel(state.target) : ""}
          </div>
        )}

        {view?.progress && (
          <div className="mt-2" data-testid="fab-mill-progress">
            <div
              role="progressbar"
              aria-label="fab_mill install progress"
              aria-valuemin={0}
              aria-valuemax={100}
              {...(view.progress.fraction !== null ? { "aria-valuenow": Math.round(view.progress.fraction * 100) } : {})}
              className="h-2 w-full overflow-hidden rounded bg-panel-2"
            >
              <div
                className={view.progress.fraction === null ? "h-full w-1/3 animate-pulse rounded bg-accent" : "h-full rounded bg-accent transition-[width]"}
                style={view.progress.fraction === null ? undefined : { width: `${Math.round(view.progress.fraction * 100)}%` }}
              />
            </div>
            <div className="mt-1 text-[11px] text-muted">{view.progress.text}</div>
          </div>
        )}

        {running && (
          <div className="mt-2 space-y-0.5 text-[11px] leading-5" data-testid="fab-mill-running">
            <div>
              <span className="text-muted">Web app </span>
              <code className="font-mono">{running.url}</code>
            </div>
            <div>
              <span className="text-muted">Bridge </span>
              <code className="font-mono">{running.bridgeUrl}</code>
              <span className="text-muted"> (HTTP · SSE · MCP)</span>
            </div>
          </div>
        )}

        {(state?.message || callError) && (
          <p role="alert" className={`mt-2 text-xs ${state?.status === "error" || callError ? "text-danger" : "text-warning"}`} data-testid="fab-mill-message">
            {callError ?? state?.message}
          </p>
        )}

        {view && (
          <div className="mt-3 flex flex-wrap gap-2">
            {view.actions.map((action, index) => (
              <Button
                key={action}
                size="sm"
                variant={action === "uninstall" || action === "stop" ? "danger" : index === 0 ? "primary" : "secondary"}
                disabled={view.busy || (action === "open" && embedded)}
                onClick={() => run(action)}
              >
                {actionLabel(action)}
              </Button>
            ))}
            {running && openExternal && (
              <Button size="sm" variant="ghost" onClick={() => openExternal(running.url)}>
                Open in browser
              </Button>
            )}
          </div>
        )}
      </div>

      {running && embedded && (
        // One frame for both sizes: moving an iframe in the page reloads it and loses unsaved CAM work.
        <div
          className={expanded ? "fixed inset-3 z-50 flex flex-col overflow-hidden rounded-lg border border-border bg-panel" : "overflow-hidden rounded-lg border border-border"}
          data-testid="fab-mill-embed"
          {...(expanded ? { role: "dialog", "aria-modal": true, "aria-label": "PCB Milling (fab_mill)" } : {})}
        >
          <div className="flex items-center justify-between border-b border-border bg-panel-2 px-3 py-1.5 text-[11px]">
            <span className="font-medium">fab_mill · {running.url}</span>
            <div className="flex items-center gap-1">
              <Button size="sm" variant="ghost" onClick={() => setExpanded(!expanded)}>
                {expanded ? "Shrink" : "Expand"}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setEmbedded(false)}>
                Hide
              </Button>
            </div>
          </div>
          <iframe
            title="fab_mill"
            src={running.url}
            className={`block w-full bg-white ${expanded ? "min-h-0 flex-1" : "h-[520px]"}`}
            sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-modals"
          />
        </div>
      )}
    </div>
  );
}
