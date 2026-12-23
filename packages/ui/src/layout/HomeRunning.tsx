import type { PrintersBridge, PrintersState, RemoteMillsBridge, RemoteMillsState } from "@fabdesk/protocol";
import { Badge, Button } from "../components/ui";
import { activePrints, printerView } from "../settings/printers";
import { desktopPrintersBridge } from "../settings/PrintersCard";
import { activeJobs, jobView } from "../settings/remote-mill";
import { desktopRemoteMillsBridge, JobProgress, useBridgeState } from "../settings/RemoteMillsCard";
import { useUiStore } from "../stores/ui";

interface Row {
  key: string;
  online: boolean;
  job: { name: string; progress: number };
  view: { label: string; tone: "success" | "warning" | "danger" | "neutral" | "accent"; detail: string };
  machine: string;
  more: string;
}

export interface HomeRunningProps {
  mills?: RemoteMillsBridge | undefined;
  printers?: PrintersBridge | undefined;
  initialMills?: RemoteMillsState;
  initialPrinters?: PrintersState;
}

/** Home: what the remote mills and 3D printers are making now. Nothing at all when they are idle. */
export function HomeRunning({ mills = desktopRemoteMillsBridge(), printers = desktopPrintersBridge(), initialMills, initialPrinters }: HomeRunningProps) {
  const millsState = useBridgeState(mills, initialMills).state;
  const printersState = useBridgeState(printers, initialPrinters).state;
  const rows: Row[] = [
    ...(millsState ? activeJobs(millsState) : []).map(({ mill, job, waiting }) => ({
      key: `${mill.id}/${job.id}`,
      online: mill.status === "online",
      job,
      view: jobView(job, mill.server?.holdJobs ?? true),
      machine: mill.name,
      more: waiting ? `${waiting} more waiting` : "",
    })),
    ...(printersState ? activePrints(printersState) : []).map((p) => ({
      key: p.id,
      online: p.connection === "online",
      job: p.job!,
      // While it is not answering, show the last known progress rather than the connection state.
      view: printerView({ ...p, connection: "online" }),
      machine: p.name,
      more: "",
    })),
  ];
  if (rows.length === 0) return null;
  return (
    <section className="fd-home-running" aria-label="Running now" data-testid="home-running">
      <div className="fd-home-list-heading">
        <h2>Running now</h2>
        <Button variant="ghost" size="sm" onClick={() => useUiStore.getState().setSettingsOpen(true, "addons")}>
          Manage machines
        </Button>
      </div>
      <ul>
        {rows.map(({ key, online, job, view, machine, more }) => (
          <li key={key} className="text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <strong>{job.name}</strong>
              <Badge tone={online ? view.tone : "neutral"}>{online ? view.label : "Last known"}</Badge>
              <span className="text-muted">{[view.detail, machine, more, online ? "" : "not answering"].filter(Boolean).join(" · ")}</span>
            </div>
            <JobProgress job={job} />
          </li>
        ))}
      </ul>
    </section>
  );
}
