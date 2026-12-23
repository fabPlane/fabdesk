import type { RemoteMillBridge, RemoteMillJob, RemoteMillJobAction, RemoteMillState } from "@fabdesk/protocol";
import { useEffect, useState } from "react";
import { Badge, Button, Input } from "../components/ui";
import { ACTION_LABEL, jobView, machineText, statusView } from "./remote-mill";

/** Absent in the web and mobile hosts, and in desktop builds older than the feature. */
export function desktopRemoteMillBridge(): RemoteMillBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { fabdesk?: { remoteMill?: RemoteMillBridge } }).fabdesk?.remoteMill;
}

export interface RemoteMillCardProps {
  bridge: RemoteMillBridge;
  /** Seed state (tests); otherwise read from the bridge on mount. */
  initialState?: RemoteMillState;
}

/** Electron wraps errors thrown in main as "Error invoking remote method '…': Error: <message>". */
export function ipcErrorText(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, "");
}

export function RemoteMillCard({ bridge, initialState }: RemoteMillCardProps) {
  const [state, setState] = useState<RemoteMillState | null>(initialState ?? null);
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const off = bridge.onState((next) => active && setState(next));
    void bridge.getState().then(
      (next) => active && setState(next),
      (e: unknown) => active && setError(ipcErrorText(e)),
    );
    return () => {
      active = false;
      off();
    };
  }, [bridge]);

  const run = async (what: string, call: () => Promise<RemoteMillState>) => {
    setBusy(what);
    setError(null);
    try {
      setState(await call());
      return true;
    } catch (e) {
      setError(ipcErrorText(e));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const status = state ? statusView(state.status) : null;
  const paired = state?.paired;
  const online = state?.status === "online";
  const needsLink = state?.status === "not_paired" || state?.status === "unauthorized";

  return (
    <div className="rounded-lg border border-border p-3" data-testid="remote-mill" data-status={state?.status ?? "loading"}>
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">Remote mill</span>
        {status ? <Badge tone={status.tone}>{status.label}</Badge> : <Badge>Loading…</Badge>}
        {paired && <span className="text-xs text-muted">{paired.name} · {paired.address}</span>}
      </div>
      <p className="text-xs leading-5 text-muted">
        Send jobs to fab_mill on another computer and watch them from here. Jobs run on that computer, so they carry
        on if fabPlane closes or the network drops.
      </p>

      {needsLink && (
        <form
          className="mt-2 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void run("pair", () => bridge.pair(link)).then((ok) => ok && setLink(""));
          }}
        >
          <Input
            type="password"
            autoComplete="off"
            spellCheck={false}
            aria-label="Connection link"
            placeholder="fabmill://… (run “fab-mill link” on the mill's computer)"
            value={link}
            onChange={(e) => setLink(e.target.value)}
          />
          <Button type="submit" size="sm" variant="primary" disabled={!link.trim() || busy !== null}>
            {busy === "pair" ? "Connecting…" : "Connect"}
          </Button>
        </form>
      )}

      {state?.server && (
        <p className={`mt-2 text-xs ${online ? "" : "text-muted"}`} data-testid="remote-mill-machine">
          {machineText(state.server)}
          {!online && state.lastSeen && ` · last seen ${new Date(state.lastSeen).toLocaleTimeString()}`}
        </p>
      )}

      {(error || state?.message) && (
        <p role="alert" className={`mt-2 text-xs ${error ? "text-danger" : "text-warning"}`}>
          {error ?? state?.message}
        </p>
      )}

      {paired && (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="primary" disabled={!online || busy !== null} onClick={() => void run("send", () => bridge.sendJob())}>
            {busy === "send" ? "Sending…" : "Send job…"}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void run("unpair", () => bridge.unpair())}>
            Disconnect
          </Button>
        </div>
      )}

      {paired && state && (state.jobs.length > 0 || online) && (
        <ul className="mt-3 divide-y divide-border border-t border-border" data-testid="remote-mill-jobs">
          {state.jobs.length === 0 && <li className="py-2 text-xs text-muted">No jobs yet.</li>}
          {state.jobs.slice(0, 20).map((job) => (
            <JobRow
              key={job.id}
              job={job}
              holdJobs={state.server?.holdJobs ?? true}
              // Stopping stays available while a slow upload is still going.
              disabled={!online || busy === job.id}
              act={(action) => void run(job.id, () => bridge.jobAction(job.id, action))}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function JobRow({ job, holdJobs, disabled, act }: { job: RemoteMillJob; holdJobs: boolean; disabled: boolean; act: (a: RemoteMillJobAction) => void }) {
  const view = jobView(job, holdJobs);
  const pct = Math.floor(job.progress * 100);
  return (
    <li className="py-2 text-xs" data-testid="remote-mill-job" data-state={job.state}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 truncate font-medium">{job.name}</span>
        <Badge tone={view.tone}>{view.label}</Badge>
        <span className="text-muted">{view.detail}</span>
        <span className="ml-auto flex gap-1">
          {view.actions.map((a) => (
            <Button key={a} size="sm" variant={a === "cancel" ? "danger" : "secondary"} disabled={disabled} onClick={() => act(a)}>
              {ACTION_LABEL[a]}
            </Button>
          ))}
        </span>
      </div>
      {view.showProgress && (
        <div role="progressbar" aria-label={`${job.name} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} className="mt-1.5 h-1.5 w-full overflow-hidden rounded bg-panel-2">
          <div className="h-full rounded bg-accent transition-[width]" style={{ width: `${pct}%` }} />
        </div>
      )}
      {job.error && <p className="mt-1 text-danger">{job.error}</p>}
      {job.warnings.length > 0 && (
        <details className="mt-1 text-muted">
          <summary>{job.warnings.length === 1 ? "1 warning" : `${job.warnings.length} warnings`}</summary>
          <ul className="list-disc pl-4">
            {job.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </details>
      )}
    </li>
  );
}
