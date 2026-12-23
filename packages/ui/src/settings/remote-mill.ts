/** View model for remote mills in Settings and on Home; pure so every state is unit-tested. */
import type { RemoteMill, RemoteMillJob, RemoteMillJobAction, RemoteMillServer, RemoteMillsState, RemoteMillStatus } from "@fabdesk/protocol";

type Tone = "success" | "warning" | "danger" | "neutral" | "accent";

export const ACTION_LABEL: Record<RemoteMillJobAction, string> = { pause: "Pause", resume: "Resume", cancel: "Cancel", release: "Start" };

export function statusView(status: RemoteMillStatus): { label: string; tone: Tone } {
  switch (status) {
    case "connecting":
      return { label: "Connecting…", tone: "warning" };
    case "online":
      return { label: "Connected", tone: "success" };
    case "offline":
      return { label: "Not answering", tone: "danger" };
    case "unauthorized":
      return { label: "Link no longer valid", tone: "danger" };
  }
}

export function machineText(s: RemoteMillServer): string {
  const m = s.machine;
  const parts = [m.label, m.connected ? (m.alarm ? `alarm: ${m.alarm}` : m.state) : "machine not connected"];
  if (m.connected && m.wpos) parts.push(`X ${m.wpos.x.toFixed(2)}  Y ${m.wpos.y.toFixed(2)}  Z ${m.wpos.z.toFixed(2)}`);
  if (m.connected && m.tool) parts.push(`T${m.tool}`);
  if (m.connected && m.spindleRpm) parts.push(`${Math.round(m.spindleRpm)} rpm`);
  return parts.join(" · ");
}

export function duration(seconds: number): string {
  const min = Math.round(seconds / 60);
  if (min < 1) return "under 1 min";
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

export interface JobView {
  label: string;
  tone: Tone;
  detail: string;
  showProgress: boolean;
  actions: RemoteMillJobAction[];
}

/** `holdJobs`: only someone at the machine may start or resume, so those buttons are not offered. */
export function jobView(job: RemoteMillJob, holdJobs: boolean): JobView {
  const estimate = job.estimateSeconds !== undefined ? `about ${duration(job.estimateSeconds)} of machine time` : "";
  const pct = `${Math.floor(job.progress * 100)}%`;
  const base = { detail: job.note ?? "", showProgress: false, actions: [] as RemoteMillJobAction[] };
  switch (job.state) {
    case "preparing":
      return { ...base, label: "Checking", tone: "warning", detail: "making and simulating the toolpaths", actions: ["cancel"] };
    case "held":
      return { ...base, label: "Waiting for release", tone: "warning", detail: job.note ?? estimate, actions: holdJobs ? ["cancel"] : ["release", "cancel"] };
    case "queued":
      return { ...base, label: "Queued", tone: "neutral", detail: estimate, actions: ["cancel"] };
    case "running":
      return { ...base, label: "Running", tone: "accent", detail: [pct, job.note ?? estimate].filter(Boolean).join(" · "), showProgress: true, actions: ["pause", "cancel"] };
    case "paused":
      return { ...base, label: "Paused", tone: "warning", detail: [pct, job.note === "paused" ? "" : job.note, holdJobs ? "resume it at the machine" : ""].filter(Boolean).join(" · "), showProgress: true, actions: holdJobs ? ["cancel"] : ["resume", "cancel"] };
    case "completed":
      return { ...base, label: "Done", tone: "success", detail: job.finishedAt ? new Date(job.finishedAt).toLocaleTimeString() : "" };
    case "failed":
      return { ...base, label: "Failed", tone: "danger" };
    case "cancelled":
      return { ...base, label: "Cancelled", tone: "neutral" };
    case "interrupted":
      return { ...base, label: "Interrupted", tone: "danger", detail: job.startedAt ? `at ${pct}` : "" };
  }
}

export interface ActiveJob {
  mill: RemoteMill;
  job: RemoteMillJob;
  /** Jobs on the same mill that have yet to start. */
  waiting: number;
}

/** What the mills are cutting now, for Home. A mill that stopped answering keeps its last known job. */
export function activeJobs(state: RemoteMillsState): ActiveJob[] {
  return state.mills.flatMap((mill) => {
    const waiting = mill.jobs.filter((j) => j.state === "queued" || j.state === "held" || j.state === "preparing").length;
    return mill.jobs.filter((j) => j.state === "running" || j.state === "paused").map((job) => ({ mill, job, waiting }));
  });
}
