import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assembled,
  capValue,
  changePage,
  changeSummary,
  changeSvgStandalone,
  classify,
  diffModels,
  dispose,
  evaluate,
  fixProposals,
  fnmatch,
  findingId,
  impedance,
  importExpert,
  informational,
  informationalLines,
  judge,
  loadNetlist,
  modelOf,
  netVolts,
  openReviewProject,
  pinsense,
  reviewGate,
  reviewStatus,
  runReview,
  traceRiseC,
  type CliResult,
  type ReviewEnv,
  type ReviewRecord,
} from "../src/index";
import { applyCards } from "../src/review/rulecards";
import { checkDivider, checkDrc, customCheckArgv, customCommand, ipc2221ExternalAmps, signalWidthSupplies } from "../src/review/checks";
import { writeJsonFile } from "../src/files";
import { NETLIST, PCB, comp, fakeEnv, fp, node } from "./review-fixture";

const dirs: string[] = [];
const tmp = async () => {
  const d = await mkdtemp(join(tmpdir(), "review-"));
  dirs.push(d);
  return d;
};
beforeAll(() => {
  process.env["FABDESK_FETCH_CACHE"] = join(tmpdir(), "review-test-empty-cache");
});
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

async function project(opts: { pcb?: string } = {}) {
  const dir = await tmp();
  await writeFile(join(dir, "board.kicad_pcb"), opts.pcb ?? PCB);
  await writeFile(join(dir, "board.kicad_sch"), "(kicad_sch)");
  return dir;
}


describe("finding ids and judgement", () => {
  test("ids follow the toolkit's rule", () => {
    expect(findingId({ layer: "L3", rule: "DECAP", ref: "U1", pad: "", key: "" })).toBe("L3:DECAP:U1:-");
    expect(findingId({ layer: "L1", rule: "ERC", ref: "", pad: "", key: "error-pin not/connected" })).toBe("L1:ERC:-:-:error-pin_not_connected");
  });
  test("notes never block; a question needs a reason; fix stays open", () => {
    expect(judge({ severity: "note" }, null)).toEqual([false, "note"]);
    expect(judge({ severity: "question" }, null)).toEqual([true, "no disposition"]);
    expect(judge({ severity: "question" }, { state: "accept", by: "agent", reason: "" })).toEqual([true, "disposition has no reason"]);
    expect(judge({ severity: "question" }, { state: "fix", by: "agent", reason: "r" })[0]).toBe(true);
    // the agent's word alone does not waive a question: a third source, the owner, or the owner's delegation does
    expect(judge({ severity: "question" }, { state: "accept", by: "agent", reason: "r" })[1]).toContain("needs evidence (third_source) or the owner");
    expect(judge({ severity: "question" }, { state: "accept", by: "agent", reason: "r", third_source: "datasheet p4" })[0]).toBe(false);
    expect(judge({ severity: "question" }, { state: "accept", by: "agent", reason: "r" }, { preferences: { workflow_decides: ["questions"] } })[0]).toBe(false);
    expect(judge({ severity: "question" }, { state: "accept", by: "owner", reason: "r" })[0]).toBe(false);
  });
  test("false-positive needs a third source; an agent's must-fix accept needs the owner's leave and evidence", () => {
    expect(judge({ severity: "question" }, { state: "false-positive", by: "agent", reason: "r" })[1]).toBe("false-positive needs a third source");
    const d = { state: "accept" as const, by: "agent", reason: "r", third_source: "datasheet p4" };
    expect(judge({ severity: "must-fix" }, d)[1]).toContain("asks to be asked");
    expect(judge({ severity: "must-fix" }, d, { preferences: { ask_owner_for: [] } })[0]).toBe(false);
    expect(judge({ severity: "must-fix" }, { ...d, third_source: "" }, { preferences: { ask_owner_for: [] } })[1]).toContain("needs evidence");
    expect(judge({ severity: "must-fix" }, { ...d, by: "owner" })[0]).toBe(false);
  });
  test("only the owner defers a question, and a deferral is not a measured pass", () => {
    expect(judge({ severity: "question" }, { state: "defer", by: "agent", reason: "Independent reviewer unavailable in this session" })).toEqual([true, "question deferred by agent: the owner decides"]);
    expect(judge({ severity: "question" }, { state: "defer", by: "owner", reason: "Independent reviewer unavailable in this session" })).toEqual([false, "defer"]);
    expect(judge({ severity: "question" }, { state: "defer", by: "agent", reason: "  " })[0]).toBe(true);
    expect(judge({ severity: "must-fix" }, { state: "defer", by: "agent", reason: "later" })[0]).toBe(true);
  });
  test("fnmatch matches whole names", () => {
    expect(fnmatch("L2:O:C18_U1:3", "L2:O:C18_U1:*")).toBe(true);
    expect(fnmatch("L2:O:C18_U1:3", "L2:O:C18_U?:3")).toBe(true);
    expect(fnmatch("L2:O:C18_U1:3", "L2:O:C18")).toBe(false);
  });
});

describe("netlist and pin semantics", () => {
  test("USB polarity takes precedence over fuzzy names and part-specific GPIO aliases", () => {
    expect(pinsense.same("USB_D+", "USB_D-")).toBe(false);
    expect(pinsense.same("USB_DP", "USB_DM")).toBe(false);
    expect(pinsense.samePartPin("C2913198", "13", "USB_D-", "IO19")).toBe(true);
    expect(pinsense.samePartPin("C2913198", "14", "USB_D+", "IO20")).toBe(true);
    expect(pinsense.samePartPin("C2913198", "14", "USB_D-", "IO20")).toBe(false);
    expect(pinsense.samePartPin("C2913198", "13", "USB_D+", "IO20")).toBe(false);
    expect(pinsense.samePartPin("C12345", "14", "USB_D+", "IO20")).toBe(false);
  });

  test("the XML netlist reads parts, pins in netlist order and generic names", () => {
    const comps = loadNetlist(NETLIST);
    expect([...comps.keys()]).toEqual(["J1", "U1", "C1"]);
    const j1 = comps.get("J1")!;
    expect(j1.pins.get("1")).toEqual({ name: "1", type: "passive", net: "SIG", nodes: 2 });
    expect([...comps.get("U1")!.pins.keys()]).toEqual(["1", "2", "3", "4"]);
  });
  test("a silent FAULT output (F) and a supply pin on ground (R) are found; a generic symbol (G) on an active part too", async () => {
    const xml = `<export><components>${comp("U7", "X", "Conn", "Y")}${comp("U1", "MCU", "MCU", "X")}</components><nets>
<net code="1" name="GND">${node("U1", "1", "VDD", "power_in")}${node("U1", "2", "GND", "power_in")}${node("U1", "3", "IO", "bidirectional")}</net>
<net code="2" name="N1">${node("U7", "1", "1", "passive")}${node("U7", "2", "2", "passive")}${node("U7", "3", "3", "passive")}</net>
<net code="3" name="X">${node("U1", "4", "FAULT", "open_collector")}</net></nets></export>`;
    const res = await pinsense.review(loadNetlist(xml), null);
    const by = Object.fromEntries(res.raw.map((x) => [`${x.rule}:${x.ref}:${x.pin}`, x.severity]));
    expect(by["G:U7:*"]).toBe("warning");
    expect(by["F:U1:4"]).toBe("warning");
    expect(by["R:U1:1"]).toBe("error");
  });
  test("pin name comparison", () => {
    expect(pinsense.same("DP", "D+")).toBe(true);
    expect(pinsense.same("GND", "VSS")).toBe(true);
    expect(pinsense.same("SDA", "SCL")).toBe(false);
    expect(pinsense.numeric("Pin_3")).toBe(true);
    expect(pinsense.isGndNet("a74::PGND")).toBe(true);
  });
  test("rule cards walk from a pin through two-terminal parts (a datasheet card checked against the PDF raises must-fix)", async () => {
    const xml = `<export><components>${comp("U1", "TPS62822", "P", "Q")}${comp("R1", "10k", "D", "R")}${comp("C5", "100n", "D", "C")}</components><nets>
<net code="1" name="FBN">${node("U1", "1", "FB", "input")}${node("R1", "1", "~", "passive")}</net>
<net code="2" name="VOUT">${node("R1", "2", "~", "passive")}</net>
<net code="3" name="SW">${node("U1", "2", "SW", "output")}</net>
<net code="4" name="GND">${node("U1", "3", "GND", "power_in")}${node("C5", "1", "~", "passive")}</net></nets></export>`;
    const card = { match: "TPS62822", source_kind: "datasheet", checked_against_datasheet: true, rules: [{ pin: "FB", path: ["R"], arrives_pin: "SW", why: "divider" }], _file: "t.json" };
    const r = await applyCards(loadNetlist(xml), [card], null);
    expect(r.evaluated).toBe(1);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]!.severity).toBe("must-fix");
    const q = await applyCards(loadNetlist(xml), [{ ...card, checked_against_datasheet: false }], null);
    expect(q.findings[0]!.severity).toBe("question");
  });
});

describe("closed-form figures", () => {
  test("stack-up parsing and a microstrip pair land where the toolkit's formula puts them", () => {
    const text = `(setup (stackup (layer "F.Cu" (type "copper") (thickness 0.035))
(layer "dielectric 1" (type "core") (thickness 0.2) (material "FR4") (epsilon_r 4.5))
(layer "B.Cu" (type "copper") (thickness 0.035))))`;
    const st = impedance.stackup(text);
    expect(st.map((s) => s.name)).toEqual(["F.Cu", "dielectric 1", "B.Cu"]);
    const geo = impedance.reference(st, "F.Cu", new Set(["B.Cu"]))!;
    expect(geo.kind).toBe("microstrip");
    // 87/sqrt(4.5+1.41) * ln(5.98*0.2/(0.8*0.2+0.035)), then the coupling factor
    const z = impedance.zdiff(0.2, 0.2, geo);
    expect(z).toBeGreaterThan(70);
    expect(z).toBeLessThan(110);
    expect(Math.round(impedance.zdiff(0.2, 0.2, geo) * 10)).toBe(Math.round(2 * ((87 / Math.sqrt(5.91)) * Math.log((5.98 * 0.2) / (0.8 * 0.2 + 0.035))) * (1 - 0.48 * Math.exp((-0.96 * 0.2) / 0.2)) * 10));
  });
  test("target comes from the class text, the name, then the interface profiles", () => {
    const profs = { usb2: { match: "USB2", zdiff: 90, tol_pct: 15 } };
    expect(impedance.targetOf("USB2_HS", {}, profs)).toEqual([null, 10, null]);
    expect(impedance.targetOf("PAIR_100R", { target: "85 ohm +/-10 %" }, profs)).toEqual([85, 10, null]);
  });
  test("trace heating inverts the IPC-2152 fit; voltages, values and capacitor ratings parse", () => {
    expect(traceRiseC(1, 0.2, 0.035)).toBeGreaterThan(traceRiseC(1, 0.4, 0.035));
    expect(netVolts("+3V3", {})).toBe(3.3);
    expect(netVolts("GND", {})).toBe(0);
    expect(netVolts("VBUS", {})).toBeNull();
    expect(netVolts("RAIL_A", { "^RAIL_": 12 })).toBe(12);
    expect(capValue("100n")).toBeCloseTo(1e-7);
    expect(capValue("10uF")).toBeCloseTo(1e-5);
    expect(assembled({ ref: "H1", flags: [], pads: [{ net: "" }] })).toBe(false);
    expect(assembled({ ref: "R1", flags: ["dnp"], pads: [{ net: "A" }] })).toBe(false);
  });
});

describe("informational findings in summaries", () => {
  const row = (i: number, severity = "note") => ({ id: `L1:DRC:R${i}:-`, check: "drc", rule: "DRC", severity, claim: `silk ${i}`, ref: i % 2 ? `R${i}` : "", pad: i % 4 === 1 ? "2" : "", net: i % 3 ? "" : "GND" });
  test("each note with rule, message and location; capped text, full list", () => {
    const items = informational({ rows: [row(1), row(2, "question"), ...Array.from({ length: 23 }, (_, i) => row(i + 3))] as never });
    expect(items).toHaveLength(24);
    expect(items[0]).toEqual({ id: "L1:DRC:R1:-", check: "drc", rule: "DRC", claim: "silk 1", location: "R1 pad 2" });
    expect(items[1]!.location).toBe("R3, net GND");
    expect(items[2]!.location).toBeNull();
    const lines = informationalLines(items);
    expect(lines[0]).toBe("Informational, not blocking (24):");
    expect(lines[1]).toBe("  - DRC: silk 1 (R1 pad 2) [L1:DRC:R1:-]");
    expect(lines).toHaveLength(1 + 20 + 1);
    expect(lines.at(-1)).toBe("  ... 4 more (full list in the structured result and review.md)");
    expect(informationalLines([])).toEqual([]);
    expect(informationalLines(items.slice(0, 2), 20, "  ")[0]).toBe("  Informational, not blocking (2):");
  });
});

describe("a review run, the gate and dispositions", () => {
  test("every check runs; findings carry proposals; the gate leads with them", async () => {
    const dir = await project();
    const project_ = await openReviewProject(dir);
    expect((await reviewGate(project_)).exit).toBe(1);
    const r = await runReview(project_, fakeEnv(), { offline: true });
    const names = r.review.checks.map((c) => c.name);
    expect(names).toEqual(["identity", "netlist", "erc", "drc", "pinsense", "cards", "decoupling", "current", "inner_power", "divider", "impedance", "manual", "mouth", "interconnect", "bom", "ratings", "coverage", "silk", "evidence", "custom", "pack"]);
    const by = (rule: string) => r.review.findings.filter((f) => f.rule === rule);
    expect(by("MOUTH")[0]!.severity).toBe("must-fix");
    expect(by("MOUTH")[0]!.ref).toBe("J1");
    expect(by("DECAP")[0]!.ref).toBe("U1");
    expect(by("DECAP")[0]!.evidence[0]!.data).toMatchObject({ cap: "C1", pin: "1" });
    expect(by("ERC")[0]!.severity).toBe("must-fix");
    expect(by("F")[0]!.pad).toBe("4"); // the FAULT output nobody reads
    expect(r.review.findings.every((f) => f.severity === "note" || f.proposal)).toBe(true);
    const g = await reviewGate(project_);
    expect(g.exit).toBe(2);
    expect(g.lines[0]).toMatch(/^REVIEW GATE: \d+ open/);
    expect(g.lines.some((l) => l.includes("NEEDS OWNER") || l.startsWith("- auto") || l.startsWith("- task"))).toBe(true);
    // informational findings are listed one by one, not only counted
    const notes = r.review.findings.filter((f) => f.severity === "note");
    expect(notes.length).toBeGreaterThan(0);
    expect(g.informational!.map((i) => i.id)).toEqual(notes.map((f) => f.id));
    expect(g.lines).toContain(`Informational, not blocking (${notes.length}):`);
    expect(g.lines.some((l) => l.includes(`[${notes[0]!.id}]`) && l.includes(notes[0]!.claim))).toBe(true);
    expect((await reviewStatus(project_)).informational).toHaveLength(notes.length);
    // the report is a page: verdict, checks table, to-settle list with the proposal under each rule once
    const md = await readFile(join(r.dir, "review.md"), "utf8");
    expect(md).toContain("# Review");
    expect(md).toContain("**proposed (");
  });

  test("dispose settles by id and wildcard; stale design blocks; an edit makes the review stale", async () => {
    const dir = await project();
    const p = await openReviewProject(dir);
    await runReview(p, fakeEnv(), { offline: true });
    await expect(dispose(p, { id: "nope", state: "accept", by: "agent", reason: "r" })).rejects.toThrow("no finding");
    await expect(dispose(p, { id: "L3:DECAP:U1:-", state: "maybe", by: "agent", reason: "r" })).rejects.toThrow("state must be one of");
    const open = (await reviewStatus(p)).open;
    expect(open).toBeGreaterThan(3);
    const d = await dispose(p, { id: "L*", state: "accept", by: "owner", reason: "reviewed on the bench", third_source: "bench log" });
    expect(d.disposed.length).toBeGreaterThan(3);
    // the pilot case: the agent deferring the independent review itself must not pass the gate
    await dispose(p, { id: "L8:EXPERT:-:-:pending", state: "defer", by: "agent", reason: "Independent reviewer unavailable for this session" });
    expect((await reviewGate(p)).exit).toBe(2);
    await dispose(p, { id: "L8:EXPERT:-:-:pending", state: "defer", by: "owner", reason: "Independent reviewer unavailable for this session" });
    const g = await reviewGate(p);
    expect(g.exit).toBe(0);
    expect(g.evidence?.independentReview).toBe("deferred");
    expect(g.lines.join("\n")).toContain("defer by owner: Independent reviewer unavailable");
    expect(g.state).toBe("pass");
    // disposition carries by id into the next run and is marked carried
    await writeFile(join(dir, "board.kicad_pcb"), PCB + "\n");
    expect((await reviewGate(p)).exit).toBe(1);
    expect((await reviewGate(p)).lines[0]).toContain("stale");
    const r2 = await runReview(p, fakeEnv(), { offline: true });
    const carried = r2.evaluation.rows.filter((x) => x.carried);
    expect(carried.length).toBeGreaterThan(3);
    expect((await reviewGate(p)).exit).toBe(0);
  });

  test("a check that cannot run is an error and the gate never passes it", async () => {
    const dir = await project();
    const p = await openReviewProject(dir);
    await runReview(p, fakeEnv({ drcFails: true, calls: [] }), { offline: true });
    await dispose(p, { id: "*", state: "accept", by: "owner", reason: "r", third_source: "s" });
    const g = await reviewGate(p);
    expect(g.exit).toBe(3);
    expect(g.errors).toBe(true);
  });

  test("a design that changes during the run is an error", async () => {
    const dir = await project();
    const p = await openReviewProject(dir);
    let done = false;
    const env = fakeEnv({
      calls: [],
      touch: async () => {
        if (!done) {
          done = true;
          await writeFile(join(dir, "board.kicad_pcb"), PCB + "\n");
        }
      },
    });
    const r = await runReview(p, env, { offline: true });
    expect(r.review.checks.find((c) => c.name === "hash-stable")?.status).toBe("error");
  });

  test("an owner decision in the intent file settles what it covers, cited, in every later run", async () => {
    const dir = await project();
    await writeJsonFile(join(dir, ".fabdesk", "board", "review", "intent.json"), { decisions: [{ id: "D1", decision: "the USB-C faces in on purpose", date: "2026-11-12", covers: [{ rule: "MOUTH", refs: ["J1"] }] }] });
    const p = await openReviewProject(dir);
    const r = await runReview(p, fakeEnv(), { offline: true });
    const row = r.evaluation.rows.find((x) => x.rule === "MOUTH")!;
    expect(row.open).toBe(false);
    expect(row.disposition?.reason).toContain("intent decision D1");
    expect(row.proposal?.apply.kind).toBe("disposition");
  });

  test("partial runs are not the project's review", async () => {
    const dir = await project();
    const p = await openReviewProject(dir);
    await runReview(p, fakeEnv(), { checks: ["identity", "netlist", "mouth"], offline: true });
    expect((await reviewGate(p)).exit).toBe(1);
  });

  test("custom checks are data, run only when trusted, and a bad output is an error", async () => {
    const dir = await project();
    const cd = join(dir, ".fabdesk", "board", "review", "checks.d");
    await mkdir(cd, { recursive: true });
    await writeFile(join(cd, "mine.json"), JSON.stringify({ name: "mine", layer: "L3", run: `echo '[{"rule":"X","severity":"must-fix","claim":"nope","ref":"U1"}]'` }));
    const p = await openReviewProject(dir);
    const off = await runReview(p, fakeEnv(), { checks: ["custom"], offline: true });
    expect(off.review.checks[0]!.status).toBe("skipped");
    expect(off.review.findings).toHaveLength(0);
    const on = await runReview(p, { ...fakeEnv(), trustCustom: true }, { checks: ["custom"], offline: true });
    expect(on.review.findings.map((f) => f.id)).toEqual(["L3:X:U1:-"]);
    await writeFile(join(cd, "mine.json"), JSON.stringify({ name: "mine", run: "echo not-json" }));
    const bad = await runReview(p, { ...fakeEnv(), trustCustom: true }, { checks: ["custom"], offline: true });
    expect(bad.review.checks[0]!.status).toBe("error");
  });

  test("substituted paths are quoted for the shell: spaces, $() and ; are data", async () => {
    expect(customCommand("x {pcb}", { pcb: "/a b/it's.kicad_pcb" }, undefined, "linux")).toBe(`x '/a b/it'\\''s.kicad_pcb'`);
    expect(customCommand(`x "{pcb}" '{out}'`, { pcb: "/a b", out: "/o" }, "bash", "linux")).toBe("x '/a b' '/o'");
    expect(customCommand("x {pcb}", { pcb: "C:\\a b\\it's.kicad_pcb" }, "pwsh", "win32")).toBe("x 'C:\\a b\\it''s.kicad_pcb'");
    expect(customCommand("x {pcb}", { pcb: "C:\\a b\\b.kicad_pcb" }, undefined, "win32")).toBe('x "C:\\a b\\b.kicad_pcb"');
    expect(customCommand("x {pcb}", { pcb: "C:\\100%\\b.kicad_pcb" }, undefined, "win32")).toEqual({ error: expect.stringContaining("cannot quote") });
    if (process.platform === "win32") return;
    const root = await mkdtemp(join(tmpdir(), "q-"));
    const nasty = join(root, "a b;$(touch PWNED)`touch PWNED2`'x");
    await mkdir(nasty, { recursive: true });
    await writeFile(join(nasty, "b.kicad_pcb"), "(kicad_pcb)");
    const cmd = customCommand("test -f {pcb} && echo ok", { pcb: join(nasty, "b.kicad_pcb") }, undefined, "linux") as string;
    const p = Bun.spawn(["/bin/sh", "-c", cmd], { cwd: root, stdout: "pipe" });
    expect((await new Response(p.stdout).text()).trim()).toBe("ok");
    expect((await readdir(root)).filter((n) => n.startsWith("PWNED"))).toEqual([]);
  });

  test("untrusted owner checks are named in the gate, not silently skipped", async () => {
    const dir = await project();
    const cd = join(dir, ".fabdesk", "board", "review", "checks.d");
    await mkdir(cd, { recursive: true });
    await writeFile(join(cd, "mine.json"), JSON.stringify({ name: "mine", run: "echo '[]'" }));
    const p = await openReviewProject(dir);
    await runReview(p, fakeEnv(), { offline: true });
    const g = await reviewGate(p);
    expect(g.notRun).toBe(1);
    expect(g.lines.some((l) => l.includes("1 owner check(s) not run (trustCustom off)"))).toBe(true);
  });

  test("custom checks run in the platform shell unless they name one", () => {
    expect(customCheckArgv("echo hi", undefined, "linux")).toEqual({ argv: ["/bin/sh", "-c", "echo hi"], verbatim: false });
    expect(customCheckArgv("echo hi", undefined, "darwin")).toEqual({ argv: ["/bin/sh", "-c", "echo hi"], verbatim: false });
    const win = customCheckArgv("python checks\\x.py C:\\b\\a.kicad_pcb", undefined, "win32");
    expect(typeof win).toBe("object");
    if (typeof win === "string") return;
    expect(win.verbatim).toBe(true);
    expect(win.argv.slice(1)).toEqual(["/d", "/s", "/c", '"python checks\\x.py C:\\b\\a.kicad_pcb"']);
    expect(win.argv[0]).toMatch(/cmd\.exe$/i);
    expect(customCheckArgv("x", "bash", "linux")).toEqual({ argv: ["bash", "-c", "x"], verbatim: false });
    expect(customCheckArgv("x", "bash", "win32")).toEqual({ argv: ["bash", "-c", "x"], verbatim: false });
    expect(customCheckArgv("x", "powershell", "win32")).toEqual({ argv: ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "x"], verbatim: false });
    expect(customCheckArgv("x", "pwsh", "darwin")).toEqual({ argv: ["pwsh", "-NoProfile", "-NonInteractive", "-Command", "x"], verbatim: false });
    expect(customCheckArgv("x", "cmd", "linux")).toContain("only on Windows");
    expect(customCheckArgv("x", "zsh", "linux")).toContain("unknown shell");
  });

  test.skipIf(process.platform === "win32")("a custom check that declares bash gets bash; an unknown shell is an error", async () => {
    const dir = await project();
    const cd = join(dir, ".fabdesk", "board", "review", "checks.d");
    await mkdir(cd, { recursive: true });
    // [[ ]] and $BASH_VERSION are bash-only: under dash (Debian /bin/sh) this would print nothing
    await writeFile(join(cd, "b.json"), JSON.stringify({ name: "b", shell: "bash", run: `[[ -n "$BASH_VERSION" ]] && echo '[{"rule":"B","severity":"note","claim":"bash"}]'` }));
    const p = await openReviewProject(dir);
    const on = await runReview(p, { ...fakeEnv(), trustCustom: true }, { checks: ["custom"], offline: true });
    expect(on.review.checks[0]!.status).not.toBe("error");
    expect(on.review.findings.map((f) => f.claim)).toEqual(["bash"]);
    await writeFile(join(cd, "b.json"), JSON.stringify({ name: "b", shell: "fish", run: "echo '[]'" }));
    const bad = await runReview(p, { ...fakeEnv(), trustCustom: true }, { checks: ["custom"], offline: true });
    expect(bad.review.checks[0]!.status).toBe("error");
    expect(bad.review.checks[0]!.detail).toContain('unknown shell "fish"');
  });

  test("missing optional review settings never hide an explicitly required file", async () => {
    const dir = await project();
    const check = async () => {
      const p = await openReviewProject(dir);
      const r = await runReview(p, fakeEnv(), { checks: ["identity"], offline: true });
      return r.review.findings.filter(f => f.rule === "FILES").map(f => f.claim);
    };
    expect(await check()).toEqual([]);
    await writeJsonFile(join(dir, ".fabdesk", "board", "review", "config.json"), {
      hash_extra: ["requirements.md", ".fabdesk/board/review/intent.json"],
    });
    const missing = await check();
    expect(missing).toHaveLength(2);
    expect(missing.join(" ")).toContain("requirements.md");
    expect(missing.join(" ")).toContain("intent.json");
  });

  test("import_expert replaces the pending marker; a PROBLEM without evidence is a question", async () => {
    const dir = await project();
    const p = await openReviewProject(dir);
    await runReview(p, fakeEnv(), { offline: true });
    const r = await importExpert(p, { reviewer: "fresh", findings: [{ severity: "PROBLEM", ref: "U1", claim: "no reset pull-up", evidence: "" }, { severity: "PROBLEM", ref: "J1", claim: "wrong keying", evidence: "datasheet 4.2" }, { severity: "NOTE", claim: "fine" }] });
    expect(r.imported).toBe(3);
    const cur = JSON.parse(await readFile(join(r.run, "review.json"), "utf8")) as ReviewRecord;
    const ex = cur.findings.filter((f) => f.check === "expert");
    expect(ex.map((f) => f.proposal?.action)).toEqual(["no reset pull-up", "wrong keying", undefined]);
    expect(ex.map((f) => f.severity)).toEqual(["question", "must-fix", "note"]);
    expect(cur.findings.some((f) => f.id === "L8:EXPERT:-:-:pending")).toBe(false);
    expect(cur.checks.find((c) => c.name === "expert")?.detail).toBe("3 findings from fresh");
  });

  test("fix lists the proposals, settles the workflow's dispositions on apply and hands edit plans over unbuilt", async () => {
    const dir = await project();
    await writeJsonFile(join(dir, ".fabdesk", "board", "review", "intent.json"), { decisions: [] });
    // requirements make the board a flow board: the decoupling proposal becomes an edit plan
    await mkdir(join(dir, ".fabdesk", "board", "requirements"), { recursive: true });
    const p = await openReviewProject(dir);
    const r = await runReview(p, fakeEnv(), { offline: true });
    const plain = await fixProposals(p);
    expect(plain.open).toBe(r.evaluation.open.length);
    expect(plain.settled).toEqual([]);
    expect(plain.lines.some((l) => l.includes("NEEDS OWNER"))).toBe(true);
    const applied = await fixProposals(p, { apply: true });
    expect(applied.tasks.length + applied.commands.length + applied.edits.length + applied.settled.length).toBe(applied.workflow.length);
    const k = await classify(p, (await reviewGate(p)).exit === 2 ? evaluate(r.review, {}).open : []);
    expect(k.owner.length + k.auto.length + k.task.length + k.candidate.length).toBe(evaluate(r.review, {}).open.length);
  });
});

describe("the change picture", () => {
  const board = (x: number) => `(kicad_pcb (version 20250114) (gr_rect (start 0 0) (end 20 20) (layer "Edge.Cuts"))
	${fp("C1", x, 5, [["1", "A", 0, 0], ["2", "B", 1, 0]])}
	(segment (start 1 1) (end 9 1) (width 0.2) (layer "F.Cu") (net "A"))
	${x > 5 ? '(segment (start 1 2) (end 9 2) (width 0.2) (layer "F.Cu") (net "A"))\n	(via (at 3 3) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "A"))' : ""}
)`;
  test("moved parts, added copper and the counts", () => {
    const d = diffModels(modelOf(board(5)), modelOf(board(10)));
    expect(d.moved.map((m) => [m.ref, m.mm])).toEqual([["C1", 5]]);
    expect(d.seg_add).toHaveLength(1);
    expect(d.seg_same).toHaveLength(1);
    expect(d.via_add).toHaveLength(1);
    expect(changeSummary(d)).toBe("tracks +1/-0, vias +1/-0, parts moved 1, added 0, removed 0");
    const page = changePage(d);
    expect(page).toContain("<svg");
    expect(page).toContain("Board change");
    expect(changeSvgStandalone(d)).toContain("<style>");
    expect(changeSvgStandalone(d)).not.toContain("var(--");
  });
});

describe("SUPPLY_WIDTH: a connector-fed rail routed at signal width (no current declared)", () => {
  const seg = (net: string, w: number, x0: number, x1: number) => ({ a: [x0, 0] as [number, number], b: [x1, 0] as [number, number], w, layer: "F.Cu", net });
  const pad = (ref: string, net: string) => ({ ref, pad: "1", net, x: 0, y: 0, r: 0.3, layers: ["F.Cu"] });
  const board = (vbusW: number) => ({
    segments: [seg("SIG", 0.2, 0, 60), seg("VBUS", vbusW, 0, 10), seg("I2C_SCL_3V3", 0.2, 0, 10), seg("VBUS_EN", 0.2, 0, 10), seg("+3V3", 0.15, 0, 3)],
    pads: [pad("USB1", "VBUS"), pad("C1", "VBUS"), pad("J2", "I2C_SCL_3V3"), pad("USB1", "VBUS_EN"), pad("C2", "VBUS_EN"), pad("J3", "+3V3"), pad("C3", "+3V3")],
  });
  test("flags the narrowed rail only (not a signal named after its IO voltage, an enable line, or a short fan-out)", () => {
    const f = signalWidthSupplies({ board: board(0.15) } as never, new Set());
    expect(f.map((x) => [x.rule, x.net, x.ref, x.severity])).toEqual([["SUPPLY_WIDTH", "VBUS", "USB1", "question"]]);
    expect(f[0]!.claim).toContain("100% of 10 mm at or below 0.2 mm");
  });
  test("a rail at power width, or one with a declared current, is left to the current check", () => {
    expect(signalWidthSupplies({ board: board(0.5) } as never, new Set())).toEqual([]);
    expect(signalWidthSupplies({ board: board(0.15) } as never, new Set(["VBUS"]))).toEqual([]);
  });
  test("IPC-2221 external ampacity: 0.15 mm on 35 um at 20 C is about 0.8 A", () => {
    expect(ipc2221ExternalAmps(0.15, 0.035, 20)).toBeCloseTo(0.82, 1);
  });
});

describe("DIVIDER: a regulator's feedback divider against the rail it sets", () => {
  const pin = (name: string, net: string) => ({ name, type: "passive", net, nodes: 2 });
  const comp = (ref: string, value: string, pins: Array<[string, string, string]>) =>
    [ref, { ref, value, footprint: "", lib: "", part: "", desc: "", fields: {}, pins: new Map(pins.map(([p, n, net]) => [p, pin(n, net)])) }] as const;
  const comps = (rBottom: string) =>
    new Map([
      comp("U702", "AP3441SHE-7B", [["5", "FB", "/FB"], ["3", "SW", "/LX"]]),
      comp("R705", "10k", [["1", "~", "M2_3V3"], ["2", "~", "/FB"]]),
      comp("R706", rBottom, [["1", "~", "/FB"], ["2", "~", "GND"]]),
    ]);
  test("2k2 gives 3.33 V at a 0.6 V reference: nothing; 1k2 gives 5.6 V: must-fix naming both resistors", async () => {
    expect((await checkDivider({ comps: comps("2k2"), project: { cfg: {} } } as never)).findings).toEqual([]);
    const r = await checkDivider({ comps: comps("1k2"), project: { cfg: {} } } as never);
    expect(r.findings.map((x) => [x.rule, x.ref, x.net, x.severity])).toEqual([["DIVIDER", "U702", "M2_3V3", "must-fix"]]);
    expect(r.findings[0]!.claim).toContain("R705 10k (to M2_3V3) / R706 1k2 (to ground)");
    expect(r.findings[0]!.claim).toContain("5.60 V at 0.6 V");
  });
  test("a rail whose voltage is not known (no declared voltage, none in its name) is not judged", async () => {
    const c = comps("1k2");
    c.get("R705")!.pins.get("1")!.net = "VOUT";
    expect((await checkDivider({ comps: c, project: { cfg: {} } } as never)).detail).toBe("0 feedback divider(s) checked");
  });
});


describe("the review's drc check and the board's acceptance", () => {
  test("named PWR proxies go to A7; only the courtyard overlaps acceptance.json names go to A2's exceptions", async () => {
    const out = await tmp();
    const overlap = (a: string, b: string) => ({ type: "courtyards_overlap", severity: "error", description: "Courtyards overlap", items: [{ description: `Footprint ${a}` }, { description: `Footprint ${b}` }] });
    const drc = {
      violations: [
        overlap("J1", "U1"),
        overlap("U1", "C1"),
        { type: "track_width", severity: "error", description: "Track width (rule 'PWR_LOGIC_3313 inner width'; min 0.25 mm; actual 0.2 mm)" },
        { type: "track_width", severity: "error", description: "Track width (rule 'USB90 width'; min 0.1 mm)" },
      ],
      unconnected_items: [],
      schematic_parity: [],
    };
    const env = { kicadVersion: "fake", kicad: async (args: string[]) => (await writeFile(args[args.indexOf("-o") + 1]!, JSON.stringify(drc)), { stdout: "", stderr: "", exitCode: 0 }) };
    const ctx = (acceptance: unknown) => ({ out, env, project: { pcb: join(out, "b.kicad_pcb"), cfg: {} }, acceptance, drc: null }) as never;
    const r = await checkDrc(ctx({ courtyard_overlap_exceptions: [{ refs: ["U1", "J1"], basis: "measured" }] }));
    const claims = r.findings.map((f) => `${f.severity} ${f.claim}`);
    expect(claims).toContain("must-fix DRC error courtyards_overlap: 2 item(s) - Courtyards overlap"); // U1-C1 is not named
    expect(claims.some(c=>c.startsWith("must-fix DRC error track_width: 2 item(s)"))).toBe(true);
    expect(claims.some((c) => c.startsWith("note 1 DRC courtyards_overlap item(s) judged by A2-named-exceptions"))).toBe(false);
    expect(claims.some((c) => c.startsWith("note 1 DRC track_width item(s) judged by A7"))).toBe(false);
    // without the key every overlap is a finding
    const bare = await checkDrc(ctx({}));
    expect(bare.findings.map((f) => f.claim)).toContain("DRC error courtyards_overlap: 2 item(s) - Courtyards overlap");
  });
});

describe("review Fetch offline env and per-host failure isolation", () => {
  test("FABDESK_OFFLINE=1 makes zero network requests on cache miss even when offline=false, while serving cache hits", async () => {
    const { Fetch: ReviewFetch, EDA_URL } = await import("../src/review/fetch");
    const cache = await tmp();
    await writeFile(
      join(cache, "eda-C1.json"),
      JSON.stringify({ url: EDA_URL("C1"), post: null, fetched: "2026-12-15T00:00:00.000Z", body: { cached: true } }) + "\n",
    );
    const oldOffline = process.env["FABDESK_OFFLINE"];
    const origFetch = globalThis.fetch;
    let calls = 0;
    try {
      process.env["FABDESK_OFFLINE"] = "1";
      globalThis.fetch = (async () => {
        calls++;
        return new Response(JSON.stringify({ live: true }), { status: 200 });
      }) as unknown as typeof fetch;
      const fx = new ReviewFetch(cache, false);
      expect((await fx.get("eda-C1", EDA_URL("C1")))?.body).toEqual({ cached: true });
      expect(await fx.get("eda-C2", EDA_URL("C2"))).toBeNull();
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = origFetch;
      if (oldOffline === undefined) delete process.env["FABDESK_OFFLINE"];
      else process.env["FABDESK_OFFLINE"] = oldOffline;
    }
  });

  test("network failure on one host trips only that host and allows healthy providers to succeed", async () => {
    const { Fetch: ReviewFetch } = await import("../src/review/fetch");
    const cache = await tmp();
    const oldOffline = process.env["FABDESK_OFFLINE"];
    const origFetch = globalThis.fetch;
    const requested: string[] = [];
    try {
      delete process.env["FABDESK_OFFLINE"];
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        requested.push(url);
        if (url.includes("broken.example")) throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch;
      const fx = new ReviewFetch(cache, false, undefined, { paceMs: 0 });
      const first = await fx.get("bad-1", "https://broken.example/a");
      expect(first?.body).toMatchObject({ _error: "reset" });
      const healthy = await fx.get("good-1", "https://easyeda.com/api/products/C1/components");
      expect(healthy?.body).toEqual({ ok: true });
      expect(await fx.get("bad-2", "https://broken.example/b")).toBeNull();
      expect(requested).toEqual(["https://broken.example/a", "https://easyeda.com/api/products/C1/components"]);
    } finally {
      globalThis.fetch = origFetch;
      if (oldOffline === undefined) delete process.env["FABDESK_OFFLINE"];
      else process.env["FABDESK_OFFLINE"] = oldOffline;
    }
  });
});
