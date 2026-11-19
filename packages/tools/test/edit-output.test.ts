import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { edit, parseBoard, layout } from "@fabdesk/board-workflow";
import { createRegistry } from "../src";
import { editSummary, editPresentation } from "../src/tools/edit-output";
import { topLevelSpans } from "../../board-workflow/src/sexpr";
const interfBoard = layout.nameCopperNets(
  readFileSync(
    new URL(
      "../../../vendor/fab_pcb/e2e/fixtures/boards/interf_u/interf_u.kicad_pcb",
      import.meta.url,
    ),
    "utf8",
  ),
).text;
const publicBoard = layout.nameCopperNets(
  readFileSync(
    new URL(
      "../../../vendor/fab_pcb/e2e/fixtures/boards/stickhub/StickHub.kicad_pcb",
      import.meta.url,
    ),
    "utf8",
  ),
).text;
for (const [label, before] of [
  [
    "synthetic",
    `(kicad_pcb ${Array.from({ length: 8 }, (_, i) => `(segment (start 0 ${i}) (end 20 ${i}) (width .4) (layer "F.Cu") (net "SIGNAL_${i}"))`).join("")})`,
  ],
  ["public StickHub", publicBoard],
  ["public interf_u", interfBoard],
])
  test(`${label}: complete wire result fits with several measured findings`, () => {
    const nets = [...new Set(parseBoard(before!).segments.map((s) => s.net))].slice(
      0,
      label === "synthetic" ? 8 : Infinity,
    );
    const ledger: any = {
      plan: { id: "compact" },
      impact: {},
      applied: { swaps: [], adds: [], net_changes: [] },
    };
    ledger.scope = edit.recordEditScope(
      before!,
      before!,
      { ...ledger, plan: { id: "compact", also_change: { nets, reason: "repair" } } },
      [],
    );
    let after = before!;
    for (const span of topLevelSpans(before!, "segment").reverse()) {
      const raw = before!.slice(span.start, span.end);
      if (nets.some((n) => raw.includes(`(net "${n}")`)))
        after =
          after.slice(0, span.start) +
          raw.replace(/\(width ([\d.]+)\)/, (_, w) => `(width ${Number(w) / 2})`) +
          after.slice(span.end);
    }
    if (label !== "synthetic")
      after = before!.replace(/\(width ([\d.]+)\)/g, (_, w) => `(width ${Number(w) / 2})`);
    const contract = edit.checkEditContract(before!, after, ledger);
    expect(contract.violations.length).toBeGreaterThan(3);
    if (label === "public StickHub") expect(contract.violations.length).toBe(45);
    if (label === "public interf_u") expect(contract.violations.length).toBe(111);
    const dir = ".fabdesk/board/edits/compact";
    const verdict = edit.editContractMessage(contract, dir + "/.lastmile", {
      candidate: dir,
      planId: "compact",
      record: dir + "/proof.json",
    });
    const full: any = {
      stage: "proof",
      planId: "compact",
      verdict,
      stop: false,
      candidate: { dir, pcb: dir + "/board.kicad_pcb", origin: dir + "/origin.json" },
      proof: { pass: false, contract, figures: { open: 0, drc: {}, a7: 0, a8: 0 } },
    };
    full.opens = Array.from({ length: 30 }, () => ({
      net: nets[0],
      endpoints: [
        { x: 1, y: 2, layers: ["F.Cu"] },
        { x: 3, y: 4, layers: ["B.Cu"] },
      ],
    }));
    full.proof.figures.open = 30;
    const presentation = editPresentation(full, "/project", ".fabdesk/board/replies/full.json");
    const summary = presentation.json;
    const wire = JSON.stringify({
      content: [{ type: "text", text: presentation.proofText }],
      structuredContent: { ...summary, _contract: createRegistry().contract() },
    });
    const previousWire = JSON.stringify({
      content: [{ type: "text", text: presentation.proofText }],
      structuredContent: { ...full, _contract: createRegistry().contract() },
    });
    console.log(
      `${label} findings ${contract.violations.length}, simulated opens 30, complete wire: ${previousWire.length} -> ${wire.length} chars`,
    );
    expect(previousWire.length).toBeGreaterThan(wire.length);
    expect(wire.length).toBeLessThan(label === "synthetic" ? 6000 : 10000);
    expect(summary.finding_count).toBe(contract.violations.length);
    expect(summary.findings.length).toBeLessThanOrEqual(12);
    if (contract.violations.length > 12)
      expect(summary.findings[0]?.measurement).toContain("worst measured change");
    expect(
      summary.next_calls.every((c) =>
        presentation.proofText.includes(`${c.tool} ${JSON.stringify(c.arguments)}`),
      ),
    ).toBe(true);
    expect(summary).not.toHaveProperty("proof");
    expect(JSON.stringify(summary)).not.toContain(
      "repair copper is narrower than the recorded width",
    );
  });

import { saveEditResult, EDIT_REPLY_LIMIT } from "../src/tools/edit-output";
import { mkdtemp, readdir, mkdir, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanPlan } from "../../board-workflow/src/clean";
test("saved replies retain the newest files by mtime and participate in clean", async () => {
  const dir = await mkdtemp(join(tmpdir(), "compact-retention-"));
  const folder = join(dir, ".fabdesk/board/replies");
  await mkdir(folder, { recursive: true });
  for (let i = 0; i < 55; i++) {
    const file = join(folder, `${100 - i}.json`);
    await writeFile(file, "{}");
    await utimes(file, new Date(i * 1000), new Date(i * 1000));
  }
  const saved = await saveEditResult(dir, { important: "complete evidence" });
  expect(saved.file).not.toBeNull();
  const files = await readdir(folder);
  expect(files).toHaveLength(EDIT_REPLY_LIMIT);
  expect(files).not.toContain("100.json");
  expect(files).toContain("46.json");
  expect(
    (await cleanPlan(dir)).remove.some((r) => r.path.startsWith(".fabdesk/board/replies/")),
  ).toBe(true);
});

test("acceptance-only findings and accepted widths/costs stay visible", () => {
  const r: any = {
    stage: "proof",
    planId: "acceptance",
    verdict: "FAIL A1_connectivity",
    stop: false,
    impact: { parts: {}, nets: {}, review: [] },
    repair: { routeAgain: ["GND"] },
    candidate: {
      dir: "/p/candidate",
      pcb: "/p/candidate/board.kicad_pcb",
      origin: "/p/candidate/origin.json",
    },
    proof: {
      pass: false,
      failing: ["A1_connectivity"],
      figures: { open: 1, drc: {}, a7: 0, a8: 0 },
      contract: {
        pass: true,
        violations: [],
        widening: { nets: ["N"], reason: "repair", cost: { N: { removed: 2, added: 3 } } },
        narrowing: { reason: "reviewed", nets: [{ net: "N", old: 0.4, new: 0.2 }] },
      },
    },
  };
  const s = editSummary(r, "/p", "result.json");
  expect(s.findings[0]?.subject).toBe("A1_connectivity");
  expect(s.accepted.some((a) => a.measurement.includes("0.4 → 0.2"))).toBe(true);
  expect(s.accepted.some((a) => a.measurement.includes('"removed":2'))).toBe(true);
  expect(s.next_calls.some((c) => (c.arguments as any).connect?.net === "GND")).toBe(true);
});

import { lastmileOutput } from "../src/tools/edit-output";
test("last-mile compacts contract evidence and retains validation and adoption output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "compact-action-"));
  const figures: any = {
    open: 0,
    drc: {},
    a7: 0,
    a8: 0,
    pairs_todo: 0,
    keep: { pass: true, violations: [], widening: null },
    keepContext: { planId: "action" },
  };
  const warnings = ["Return-path warning: via changes reference plane"];
  const data = {
    return_path_warnings: warnings,
    summary: { A1_connectivity: true },
    all_pass: true,
    figures,
    paths: [{ p: 1, n: 2 }],
    rows: [{ ref: "J1" }],
    canonicalDrc: { status: "measured" },
    standing: { moved: [] },
  };
  const validated = await lastmileOutput(
    dir,
    "validate",
    dir,
    dir,
    figures,
    JSON.stringify(data),
    data,
  );
  expect(validated.text).toContain(warnings[0]!);
  expect(validated.text).not.toContain('"keep"');
  expect(validated.json).toMatchObject({
    return_path_warnings: warnings,
    paths: data.paths,
    rows: data.rows,
    canonicalDrc: data.canonicalDrc,
    standing: data.standing,
  });
  const actionText =
    "Adopted board.kicad_pcb\nSaved board now: open 0 drc 0\nCopper changed on nets: SIG";
  const adopted = await lastmileOutput(dir, "accept", dir, dir, figures, actionText, data);
  expect(adopted.text).toContain(actionText);
  expect(adopted.json.canonicalDrc).toEqual(data.canonicalDrc);
  expect(adopted.text).not.toContain("PASS edit contract");
});

test("pending impact plans survive later saves and clean",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"pending-impact-"));
 const pending=await saveEditResult(dir,{id:"pending",remove:["C1"]},".plan");
 expect(pending.file).not.toBeNull();
 await utimes(join(dir,pending.file!),new Date(0),new Date(0));
 for(let i=0;i<EDIT_REPLY_LIMIT+1;i++) await saveEditResult(dir,{id:i});
 expect(JSON.parse(await Bun.file(join(dir,pending.file!)).text()).id).toBe("pending");
 const plan=await cleanPlan(dir);expect(plan.remove.some(r=>r.path===pending.file)).toBe(false);
});
