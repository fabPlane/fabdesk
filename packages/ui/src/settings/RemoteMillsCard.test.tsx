import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { RemoteMill, RemoteMillJob, RemoteMillJobState, RemoteMillsBridge, RemoteMillsState } from "@fabdesk/protocol";
import { HomeMilling } from "../layout/HomeMilling";
import { ipcErrorText, RemoteMillsCard } from "./RemoteMillsCard";
import { duration, jobView } from "./remote-mill";

const none: RemoteMillsState = { mills: [], discovery: { enabled: false, found: [] } };
const same = async () => none;
const bridge: RemoteMillsBridge = { getState: same, add: same, rename: same, remove: same, sendJob: same, jobAction: same, setDiscovery: same, ask: same, stopAsking: same, onState: () => () => {} };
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
const mill = (jobs: RemoteMillJob[], more: Partial<RemoteMill> = {}): RemoteMill => ({
  id: "m1",
  name: "Workshop mill",
  address: "192.168.1.5:4330",
  status: "online",
  server: { name: "Workshop mill", version: "0.3.0", holdJobs: false, activeJobId: null, machine: { label: "fabPlane mill v1 (simulated)", kind: "simulator", connected: true, state: "run", wpos: { x: 1, y: 2, z: -0.05 } } },
  jobs,
  lastSeen: "2026-12-23T12:00:00.000Z",
  ...more,
});
const withMills = (...mills: RemoteMill[]): RemoteMillsState => ({ ...none, mills });
const render = (s: RemoteMillsState) => renderToStaticMarkup(<RemoteMillsCard bridge={bridge} initialState={s} />);
const buttons = (html: string) => [...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].map((m) => ({ text: m[2], disabled: m[1]!.includes('disabled=""') }));
const texts = (html: string) => buttons(html).map((b) => b.text);

describe("RemoteMillsCard", () => {
  test("no mills: asks for a link, hidden like a password, and does not search the network", () => {
    const html = render(none);
    expect(html).toContain('type="password"');
    expect(html).not.toContain('checked=""');
    expect(html).not.toContain("Looking…");
    expect(buttons(html)).toEqual([{ text: "Add mill", disabled: true }]);
  });

  test("each mill has its own jobs and buttons", () => {
    const html = render(withMills(mill([job("running")]), mill([], { id: "m2", name: "Garage" })));
    expect(html).toContain('aria-valuenow="42"');
    expect(html).toContain("Z -0.05");
    expect(texts(html)).toEqual(["Send job…", "Rename", "Remove", "Pause", "Cancel", "Send job…", "Rename", "Remove", "Add mill"]);
  });

  test("offline: the last known job stays visible, marked old, with its controls disabled", () => {
    const html = render(withMills(mill([job("running")], { status: "offline", message: "No answer from the mill." })));
    expect(html).toContain("Not answering");
    expect(html).toContain("last seen");
    expect(html).toContain("Sensor board");
    expect(buttons(html).filter((b) => !b.disabled).map((b) => b.text)).toEqual(["Rename", "Remove"]);
  });

  test("found mills can be asked for access, and the code is shown while waiting", () => {
    const found = [{ id: "a", name: "Lab", address: "192.168.1.9:4330" }];
    expect(render({ ...none, discovery: { enabled: true, found: [] } })).toContain("--discoverable");
    expect(texts(render({ ...none, discovery: { enabled: true, found } }))).toEqual(["Add mill", "Connect"]);
    const waiting = render({ ...none, discovery: { enabled: true, found }, asking: { id: "a", name: "Lab", code: "482913" } });
    expect(waiting).toContain("fab-mill pair 482913");
    expect(texts(waiting)).toEqual(["Add mill", "Waiting…", "Stop waiting"]);
  });
});

describe("Home", () => {
  const home = (s: RemoteMillsState) => renderToStaticMarkup(<HomeMilling bridge={bridge} initialState={s} />);
  test("shows nothing unless something is being milled", () => {
    expect(home(none)).toBe("");
    expect(home(withMills(mill([job("completed"), job("queued"), job("held")])))).toBe("");
  });
  test("shows running and paused jobs of every mill, with what is waiting behind them", () => {
    const html = home(withMills(mill([job("running"), job("queued", { id: "j2" })]), mill([job("paused", { name: "Panel" })], { id: "m2", name: "Garage" })));
    expect(html).toContain("Sensor board");
    expect(html).toContain("1 more waiting");
    expect(html).toContain("Panel");
    expect(html).toContain("Garage");
    expect(html.match(/role="progressbar"/g)).toHaveLength(2);
  });
  test("does not claim a job is running when its mill is not answering", () => {
    const html = home(withMills(mill([job("running")], { status: "offline" })));
    expect(html).toContain("Last known");
    expect(html).not.toContain(">Running<");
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
  expect(ipcErrorText(new Error("Error invoking remote method 'fabdesk:remote-mill-add': Error: The mill refused this link."))).toBe("The mill refused this link.");
});
