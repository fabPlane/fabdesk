/** View model for 3D printers in Settings and on Home; pure so every state is unit-tested. */
import type { Printer, PrinterAction, PrintersState } from "@fabdesk/protocol";
import { duration } from "./remote-mill";

type Tone = "success" | "warning" | "danger" | "neutral" | "accent";

export function printerView(p: Printer): { label: string; tone: Tone; detail: string; showProgress: boolean; actions: PrinterAction[] } {
  const pct = p.job ? `${Math.floor(p.job.progress * 100)}%` : "";
  const layers = p.job?.layer !== undefined && p.job.layers ? `layer ${p.job.layer} of ${p.job.layers}` : "";
  const left = p.job?.remainingMinutes ? `${duration(p.job.remainingMinutes * 60)} left` : "";
  const detail = [pct, layers, left].filter(Boolean).join(" · ");
  const base = { detail: "", showProgress: false, actions: [] as PrinterAction[] };
  if (p.connection !== "online") {
    const label = { connecting: "Connecting…", offline: "Not answering", unauthorized: "Access refused" }[p.connection];
    return { ...base, label, tone: p.connection === "connecting" ? "warning" : "danger" };
  }
  switch (p.activity) {
    case "idle":
      return { ...base, label: "Ready", tone: "success" };
    case "preparing":
      return { ...base, label: "Preparing", tone: "accent", showProgress: true, actions: ["cancel"] };
    case "printing":
      return { ...base, label: "Printing", tone: "accent", detail, showProgress: true, actions: ["pause", "cancel"] };
    case "paused":
      return { ...base, label: "Paused", tone: "warning", detail, showProgress: true, actions: ["resume", "cancel"] };
    case "finished":
      return { ...base, label: "Finished", tone: "success", detail: p.job?.name ?? "" };
    case "failed":
      return { ...base, label: "Failed or cancelled", tone: "danger", detail: p.job?.name ?? "" };
    case "other":
      return { ...base, label: "Connected", tone: "neutral" };
  }
}

/** Prints in progress, for Home. A printer that is added both directly and through Bambuddy counts once. */
export function activePrints(state: PrintersState): Printer[] {
  // Added twice (directly and through Bambuddy): believe the entry that is connected, then look at what it is doing.
  const best = state.printers.filter((p) => {
    if (!p.serial) return true;
    const same = state.printers.filter((o) => o.serial === p.serial);
    return p === (same.find((o) => o.connection === "online") ?? same.find((o) => o.job) ?? same[0]);
  });
  return best.filter((p) => p.job && (p.activity === "preparing" || p.activity === "printing" || p.activity === "paused"));
}
