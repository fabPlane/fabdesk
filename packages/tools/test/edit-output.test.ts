import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { edit, parseBoard, layout } from "@fabdesk/board-workflow";
import { createRegistry } from "../src";
import { editSummary } from "../src/tools/edit-output";
import { topLevelSpans } from "../../board-workflow/src/sexpr";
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
])
  test(`${label}: complete wire result fits with several measured findings`, () => {
    const nets = [...new Set(parseBoard(before!).segments.map((s) => s.net))].slice(0, 8);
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
    const contract = edit.checkEditContract(before!, after, ledger);
    expect(contract.violations.length).toBeGreaterThan(3);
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
    const summary = editSummary(full, "/project", ".fabdesk/board/replies/full.json");
    const wire = JSON.stringify({
      content: [{ type: "text", text: verdict }],
      structuredContent: {...summary,_contract:createRegistry().contract()},
    });
    const previousWire=JSON.stringify({content:[{type:"text",text:verdict}],structuredContent:{...full,_contract:createRegistry().contract()}});
    console.log(`${label} complete wire: ${previousWire.length} -> ${wire.length} chars`);
    expect(previousWire.length).toBeGreaterThan(wire.length);
    expect(wire.length).toBeLessThan(6000);
    expect(summary.findings).toHaveLength(contract.violations.length);
    expect(
      summary.next_calls.every((c) => verdict.includes(`${c.tool} ${JSON.stringify(c.arguments)}`)),
    ).toBe(true);
    expect(summary).not.toHaveProperty("proof");
    expect(JSON.stringify(summary)).not.toContain(
      "repair copper is narrower than the recorded width",
    );
  });
