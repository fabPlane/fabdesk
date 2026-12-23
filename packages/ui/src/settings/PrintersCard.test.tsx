import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Printer, PrintersBridge, PrintersState } from "@fabdesk/protocol";
import { HomeRunning } from "../layout/HomeRunning";
import { PrintersCard } from "./PrintersCard";
import { activePrints, printerView } from "./printers";

const none: PrintersState = { printers: [], servers: [] };
const same = async () => none;
const bridge: PrintersBridge = { getState: same, add: same, addServer: same, rename: same, remove: same, act: same, sendFile: async () => "cancelled", onState: () => () => {} };
const printer = (more: Partial<Printer> = {}): Printer => ({
  id: "p1",
  name: "Bench P1S",
  model: "P1S",
  serial: "01P1",
  address: "192.168.1.40",
  connection: "online",
  activity: "printing",
  job: { name: "Enclosure", progress: 0.426, remainingMinutes: 75, layer: 12, layers: 90 },
  nozzle: 220,
  bed: 60,
  ...more,
});
const render = (s: PrintersState, form: "printer" | "server" | null = null) => renderToStaticMarkup(<PrintersCard bridge={bridge} initialState={s} initialForm={form} />);
const buttons = (html: string) => [...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].map((m) => ({ text: m[2], disabled: m[1]!.includes('disabled=""') }));

describe("PrintersCard", () => {
  test("offers both ways to add printers, and hides the access code while it is typed", () => {
    expect(buttons(render(none)).map((b) => b.text)).toEqual(["Add printer", "Add Bambuddy server"]);
    expect(render(none, "printer")).toContain('type="password"');
    expect(render(none, "printer")).toContain("Developer Mode");
    expect(render(none, "server")).toContain("API key");
  });

  test("a print shows its progress and only the buttons that apply", () => {
    const html = render({ ...none, printers: [printer()] });
    expect(html).toContain("42% · layer 12 of 90 · 1 h 15 min left");
    expect(html).toContain("nozzle 220 °C · bed 60 °C");
    expect(buttons(html).map((b) => b.text)).toEqual(["Pause", "Cancel print", "Send file…", "Rename", "Remove", "Add printer", "Add Bambuddy server"]);
  });

  test("an unreachable printer offers no controls", () => {
    const html = render({ ...none, printers: [printer({ connection: "offline", message: "No answer from the printer." })] });
    expect(html).toContain("Not answering");
    expect(html).not.toContain("progressbar");
    expect(buttons(html).filter((b) => !b.disabled).map((b) => b.text)).not.toContain("Pause");
    expect(buttons(html).find((b) => b.text === "Send file…")?.disabled).toBe(true);
  });

  test("Bambuddy printers are grouped under their server, which is what gets removed", () => {
    const html = render({ printers: [printer({ serverId: "s1" })], servers: [{ id: "s1", name: "Bambuddy at farm", address: "http://farm:8000", connection: "online" }] });
    const text = buttons(html).map((b) => b.text);
    expect(text).toContain("Remove server");
    expect(text).not.toContain("Remove");
    expect(text).not.toContain("Rename");
  });

  test("a state we do not know is never shown as printing", () => {
    expect(printerView(printer({ activity: "other" }))).toMatchObject({ label: "Connected", showProgress: false, actions: [] });
  });
});

describe("Home", () => {
  const home = (s: PrintersState) => renderToStaticMarkup(<HomeRunning printers={bridge} initialPrinters={s} />);
  test("shows active prints only", () => {
    expect(home(none)).toBe("");
    expect(home({ ...none, printers: [printer({ activity: "finished" }), printer({ id: "p2", serial: "x", activity: "idle" })] })).toBe("");
    const html = home({ ...none, printers: [printer(), printer({ id: "p2", serial: "x", name: "Farm A1", activity: "paused" })] });
    expect(html).toContain("Enclosure");
    expect(html).toContain("Farm A1");
    expect(html.match(/role="progressbar"/g)).toHaveLength(2);
  });
  test("does not claim a print is running when the printer is not answering", () => {
    const html = home({ ...none, printers: [printer({ connection: "offline" })] });
    expect(html).toContain("Last known");
    expect(html).not.toContain(">Printing<");
  });
  test("a printer added directly and through Bambuddy is shown once, by the entry that answers", () => {
    const both = [printer({ connection: "offline" }), printer({ id: "s1-7", serverId: "s1" })];
    expect(activePrints({ ...none, printers: both }).map((p) => p.id)).toEqual(["s1-7"]);
    // The one that answers says the print is over: the other's last known progress no longer counts.
    const over = [both[0]!, printer({ id: "s1-7", serverId: "s1", activity: "finished" })];
    expect(activePrints({ ...none, printers: over })).toEqual([]);
  });
});
