import type { RemoteMillsBridge, RemoteMillsState } from "@fabdesk/protocol";
import { Badge, Button } from "../components/ui";
import { activeJobs, jobView } from "../settings/remote-mill";
import { desktopRemoteMillsBridge, JobProgress, useRemoteMills } from "../settings/RemoteMillsCard";
import { useUiStore } from "../stores/ui";

/** Home: what the remote mills are cutting now. Nothing at all when they are idle. */
export function HomeMilling({ bridge = desktopRemoteMillsBridge(), initialState }: { bridge?: RemoteMillsBridge | undefined; initialState?: RemoteMillsState }) {
  const { state } = useRemoteMills(bridge, initialState);
  const active = state ? activeJobs(state) : [];
  if (active.length === 0) return null;
  return (
    <section className="fd-home-milling" aria-label="Milling now" data-testid="home-milling">
      <div className="fd-home-list-heading">
        <h2>Milling now</h2>
        <Button variant="ghost" size="sm" onClick={() => useUiStore.getState().setSettingsOpen(true, "addons")}>
          Manage mills
        </Button>
      </div>
      <ul>
        {active.map(({ mill, job, waiting }) => {
          const online = mill.status === "online";
          const view = jobView(job, mill.server?.holdJobs ?? true);
          return (
            <li key={`${mill.id}/${job.id}`} className="text-xs" data-state={job.state}>
              <div className="flex flex-wrap items-center gap-2">
                <strong>{job.name}</strong>
                <Badge tone={online ? view.tone : "neutral"}>{online ? view.label : "Last known"}</Badge>
                <span className="text-muted">
                  {[view.detail, mill.name, waiting ? `${waiting} more waiting` : "", online ? "" : "the mill is not answering"].filter(Boolean).join(" · ")}
                </span>
              </div>
              <JobProgress job={job} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
