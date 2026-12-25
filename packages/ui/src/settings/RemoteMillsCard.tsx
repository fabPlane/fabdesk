import type { RemoteMill, RemoteMillJob, RemoteMillJobAction, RemoteMillsBridge, RemoteMillsState } from "@fabdesk/protocol";
import { useEffect, useState } from "react";
import { Badge, Button, Input } from "../components/ui";
import { ACTION_LABEL, jobView, machineText, statusView } from "./remote-mill";

/** Absent in the web and mobile hosts, and in desktop builds older than the feature. */
export function desktopRemoteMillsBridge(): RemoteMillsBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { fabdesk?: { remoteMills?: RemoteMillsBridge } }).fabdesk?.remoteMills;
}

/** Electron wraps errors thrown in main as "Error invoking remote method '…': Error: <message>". */
export function ipcErrorText(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, "");
}

/** Live state from the main process. `initial` seeds tests. */
export function useBridgeState<S>(bridge: { getState(): Promise<S>; onState(cb: (state: S) => void): () => void } | undefined, initial?: S) {
  const [state, setState] = useState<S | null>(initial ?? null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    if (!bridge) return;
    let active = true;
    const off = bridge.onState((next) => active && setState(next));
    void bridge.getState().then(
      (next) => active && setState(next),
      (e: unknown) => active && setLoadError(ipcErrorText(e)),
    );
    return () => {
      active = false;
      off();
    };
  }, [bridge]);
  return { state, setState, loadError };
}

/** Runs one bridge call at a time and keeps its error next to the control that made it. */
export function useCall<S>(setState: (s: S) => void) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (what: string, call: () => Promise<S>) => {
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
  return { busy, error, run };
}

export function RemoteMillsCard({ bridge, initialState }: { bridge: RemoteMillsBridge; initialState?: RemoteMillsState }) {
  const { state, setState, loadError } = useBridgeState(bridge, initialState);
  const { busy, error, run } = useCall(setState);
  const [link, setLink] = useState("");
  const { discovery, asking } = state ?? {};

  return (
    <div className="rounded-lg border border-border p-3" data-testid="remote-mills">
      <div className="mb-1 text-sm font-medium">Remote mills</div>
      <p className="text-xs leading-5 text-muted">
        Send jobs to fab_mill on other computers and watch them from here. Jobs run on those computers, so they carry on
        if fabPlane closes or the network drops.
      </p>

      {state && state.mills.length > 0 && (
        <ul className="mt-3 space-y-2">
          {state.mills.map((mill) => (
            <MillPanel key={mill.id} mill={mill} bridge={bridge} setState={setState} />
          ))}
        </ul>
      )}

      <form
        className="mt-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void run("add", () => bridge.add(link)).then((ok) => ok && setLink(""));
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
          {busy === "add" ? "Connecting…" : "Add mill"}
        </Button>
      </form>

      <label className="mt-3 flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={discovery?.enabled ?? false}
          disabled={!state || busy !== null}
          onChange={(e) => {
            const on = e.target.checked;
            void run("discovery", () => bridge.setDiscovery(on));
          }}
        />
        Find mills on this network
      </label>
      {discovery?.enabled && (
        <div className="mt-2 text-xs" data-testid="found-mills">
          {discovery.message ? (
            <p className="text-warning">{discovery.message}</p>
          ) : (
            discovery.found.length === 0 && (
              <p className="text-muted">Looking… Only mills started with --discoverable show up here.</p>
            )
          )}
          <ul className="divide-y divide-border">
            {discovery.found.map((f) => (
              <li key={f.id} className="flex flex-wrap items-center gap-2 py-1.5">
                <span className="font-medium">{f.name}</span>
                <span className="text-muted">{f.address}</span>
                <Button size="sm" variant="secondary" className="ml-auto" disabled={busy !== null || asking?.id === f.id} onClick={() => void run("ask", () => bridge.ask(f.id))}>
                  {asking?.id === f.id ? "Waiting…" : "Connect"}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {asking && (
        <div role="status" className="mt-2 rounded-md border border-border bg-panel-2 p-3 text-xs leading-5" data-testid="asking-mill">
          <p>
            To let this computer in, someone at <strong>{asking.name}</strong> has to approve this code:
          </p>
          <p className="my-1 font-mono text-lg tracking-widest">{asking.code}</p>
          <p className="text-muted">
            Run <code className="font-mono">fab-mill pair {asking.code}</code> on that computer, or send the code to the agent that looks after it.
          </p>
          <Button size="sm" variant="ghost" onClick={() => void run("stop", () => bridge.stopAsking())}>
            Stop waiting
          </Button>
        </div>
      )}

      {(error ?? loadError ?? state?.message) && (
        <p role="alert" className={`mt-2 text-xs ${error || loadError ? "text-danger" : "text-warning"}`}>
          {error ?? loadError ?? state?.message}
        </p>
      )}
    </div>
  );
}

function MillPanel({ mill, bridge, setState }: { mill: RemoteMill; bridge: RemoteMillsBridge; setState: (s: RemoteMillsState) => void }) {
  const { busy, error, run } = useCall(setState);
  const [name, setName] = useState<string | null>(null);
  const status = statusView(mill.status);
  const online = mill.status === "online";
  return (
    <li className="rounded-md border border-border p-3" data-testid="remote-mill" data-status={mill.status}>
      <div className="flex flex-wrap items-center gap-2">
        {name === null ? (
          <span className="text-sm font-medium">{mill.name}</span>
        ) : (
          <form
            className="flex gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              void run("rename", () => bridge.rename(mill.id, name)).then((ok) => ok && setName(null));
            }}
          >
            <Input aria-label="Mill name" autoFocus maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
            <Button type="submit" size="sm" variant="secondary" disabled={busy !== null}>Save</Button>
          </form>
        )}
        <Badge tone={status.tone}>{status.label}</Badge>
        <span className="text-xs text-muted">{mill.address}</span>
      </div>
      {mill.server && (
        <p className={`mt-1 text-xs ${online ? "" : "text-muted"}`} data-testid="remote-mill-machine">
          {machineText(mill.server)}
          {!online && mill.lastSeen && ` · last seen ${new Date(mill.lastSeen).toLocaleTimeString()}`}
        </p>
      )}
      {(error || mill.message) && (
        <p role="alert" className={`mt-1 text-xs ${error ? "text-danger" : "text-warning"}`}>
          {error ?? mill.message}
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" variant="primary" disabled={!online || busy !== null} onClick={() => void run("send", () => bridge.sendJob(mill.id))}>
          {busy === "send" ? "Sending…" : "Send job…"}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setName(name === null ? mill.name : null)}>
          {name === null ? "Rename" : "Keep name"}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void run("remove", () => bridge.remove(mill.id))}>
          Remove
        </Button>
      </div>
      {(mill.jobs.length > 0 || online) && (
        <ul className="mt-2 divide-y divide-border border-t border-border" data-testid="remote-mill-jobs">
          {mill.jobs.length === 0 && <li className="py-2 text-xs text-muted">No jobs yet.</li>}
          {mill.jobs.slice(0, 20).map((job) => (
            <JobRow
              key={job.id}
              job={job}
              holdJobs={mill.server?.holdJobs ?? true}
              // Stopping stays available while a slow upload is still going.
              disabled={!online || busy === job.id}
              act={(action) => void run(job.id, () => bridge.jobAction(mill.id, job.id, action))}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

export function JobProgress({ job }: { job: { name: string; progress: number } }) {
  const pct = Math.floor(job.progress * 100);
  return (
    <div role="progressbar" aria-label={`${job.name} progress`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} className="mt-1.5 h-1.5 w-full overflow-hidden rounded bg-panel-2">
      <div className="h-full rounded bg-accent transition-[width]" style={{ width: `${pct}%` }} />
    </div>
  );
}

function JobRow({ job, holdJobs, disabled, act }: { job: RemoteMillJob; holdJobs: boolean; disabled: boolean; act: (a: RemoteMillJobAction) => void }) {
  const view = jobView(job, holdJobs);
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
      {view.showProgress && <JobProgress job={job} />}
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
