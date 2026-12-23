import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { RemoteMillBridge, RemoteMillJob, RemoteMillJobState, RemoteMillState } from "@fabdesk/protocol";
import { ipcErrorText, RemoteMillCard } from "./RemoteMillCard";
import { duration, jobView } from "./remote-mill";

const empty: RemoteMillState = { status: "not_paired", jobs: [] };
const bridge: RemoteMillBridge = {
  getState: async () => empty,
  pair: async () => empty,
  unpair: async () => empty,
  sendJob: async () => empty,
  jobAction: async () => empty,
  onState: () => () => {},
};
const job = (state: RemoteMillJobState, more: Partial<RemoteMillJob> = {}): RemoteMillJob => ({
  id: "j1",
  name: "Sensor board",
  source: "gerber",
  state,
  progress: 0.426,
  warnings: [],
  createdAt: "2026-12-23T12:00:00.000Z",
  ...more,
});
const online = (jobs: RemoteMillJob[], holdJobs = false): RemoteMillState => ({
  status: "online",
  paired: { name: "Workshop mill", address: "192.168.1.5:4330" },
  server: { name: "Workshop mill", version: "0.2.0", holdJobs, activeJobId: null, machine: { label: "fabPlane mill v1 (simulated)", kind: "simulator", connected: true, state: "run", wpos: { x: 1, y: 2, z: -0.05 } } },
  jobs,
  lastSeen: "2026-12-23T12:00:00.000Z",
});
const render = (s: RemoteMillState) => renderToStaticMarkup(<RemoteMillCard bridge={bridge} initialState={s} />);
const buttons = (html: string) => [...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].map((m) => ({ text: m[2], disabled: m[1]!.includes('disabled=""') }));

describe("RemoteMillCard", () => {
  test("not paired: asks for the link, hidden like a password", () => {
    const html = render(empty);
    expect(html).toContain('type="password"');
    expect(buttons(html)).toEqual([{ text: "Connect", disabled: true }]);
  });

  test("a running job shows progress and can be paused or cancelled", () => {
    const html = render(online([job("running")]));
    expect(html).toContain('aria-valuenow="42"');
    expect(html).toContain("Z -0.05");
    expect(buttons(html).map((b) => b.text)).toEqual(["Send job…", "Disconnect", "Pause", "Cancel"]);
    expect(buttons(html).some((b) => b.disabled)).toBe(false);
  });

  test("offline: the last known job stays visible, marked old, with its controls disabled", () => {
    const html = render({ ...online([job("running")]), status: "offline", message: "No answer from the mill." });
    expect(html).toContain("Not answering");
    expect(html).toContain("last seen");
    expect(html).toContain("Sensor board");
    expect(buttons(html).filter((b) => !b.disabled).map((b) => b.text)).toEqual(["Disconnect"]);
  });

  test("a revoked link can be replaced", () => {
    const html = render({ ...online([]), status: "unauthorized", message: "The mill no longer accepts this link." });
    expect(html).toContain("Link no longer valid");
    expect(html).toContain('aria-label="Connection link"');
  });
});

describe("job buttons", () => {
  test("starting and resuming are offered only when the server allows it from here", () => {
    expect(jobView(job("held"), true).actions).toEqual(["cancel"]);
    expect(jobView(job("held"), false).actions).toEqual(["release", "cancel"]);
    expect(jobView(job("paused"), true).actions).toEqual(["cancel"]);
    expect(jobView(job("paused"), false).actions).toEqual(["resume", "cancel"]);
  });
  test("every unfinished job can be cancelled; finished ones have no buttons", () => {
    for (const s of ["preparing", "held", "queued", "running", "paused"] as const) expect(jobView(job(s), true).actions).toContain("cancel");
    for (const s of ["completed", "failed", "cancelled", "interrupted"] as const) expect(jobView(job(s), false).actions).toEqual([]);
  });
});

test("text helpers", () => {
  expect([20, 403, 5400].map(duration)).toEqual(["under 1 min", "7 min", "1 h 30 min"]);
  expect(ipcErrorText(new Error("Error invoking remote method 'fabdesk:remote-mill-pair': Error: The mill refused this link."))).toBe("The mill refused this link.");
});
