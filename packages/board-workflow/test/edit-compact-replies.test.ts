import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { nameCopperNets } from "../src/layout/text";
import { parseBoard } from "../src/board";
import { checkEditContract, editContractMessage, recordEditScope } from "../src/edit/contract";

const synthetic = `(kicad_pcb ${Array.from({ length: 18 }, (_, i) => `(segment (start 0 ${i}) (end 20 ${i}) (width .4) (layer "F.Cu") (net "SIGNAL_${i}"))`).join("")})`;
const publicBoard = nameCopperNets(
  readFileSync(
    new URL(
      "../../../vendor/fab_pcb/e2e/fixtures/boards/stickhub/StickHub.kicad_pcb",
      import.meta.url,
    ),
    "utf8",
  ),
).text;
for (const [label, before] of [
  ["synthetic", synthetic],
  ["public StickHub", publicBoard],
] as const) {
  test(`${label}: multi-finding proof is compact and keeps full evidence`, () => {
    const ledger: any = {
      plan: { id: "compact" },
      impact: {},
      applied: { swaps: [], adds: [], net_changes: [], before: { A1_connectivity: true } },
    };
    ledger.scope = recordEditScope(before, before, ledger, []);
    ledger.scope.nets = [...new Set(parseBoard(before).segments.map((s) => s.net))];
    // Record actual source widths for all nets, then narrow the routed copy.
    ledger.scope = recordEditScope(
      before,
      before,
      {
        ...ledger,
        plan: { id: "compact", also_change: { nets: ledger.scope.nets, reason: "repair" } },
      },
      [],
    );
    const after = before.replace(/\(width ([\d.]+)\)/g, (_, w) => `(width ${Number(w) / 2})`);
    const result = checkEditContract(before, after, ledger);
    expect(result.violations.length).toBeGreaterThan(3);
    const full = JSON.stringify(result);
    const message = editContractMessage(result, "edits/compact/.lastmile");
    expect(message.length).toBeLessThan(4000);
    expect(message.match(/Next steps/g)).toHaveLength(1);
    expect(message.match(/"allow_narrower"/g)).toHaveLength(1);
    expect(message).toContain("→");
    expect(JSON.stringify(result)).toBe(full);
  });
}

test("one allowance call groups pairs and widths; calls have real context and opens are capped", () => {
  const result = {
    pass: false,
    widening: null,
    violations: [
      {
        kind: "width",
        subject: "POWER",
        detail: "complete width evidence",
        summary: "0.4 → 0.2 mm; below recorded width",
        next: { narrower: true },
      },
      ...["A", "B"].map((n) => ({
        kind: "pair",
        subject: `${n}_P / ${n}_N`,
        detail: "complete pair evidence",
        summary: "skew 1 → 3 mm (max 2 mm, over limit)",
        next: { pair: [`${n}_P`, `${n}_N`] as [string, string], tune: `tighten:^${n}_P$` },
      })),
    ],
  };
  const message = editContractMessage(result, "edit/bench", {
    candidate: 'edit/"quoted"',
    planId: 'plan"id',
    record: "edit/proof.json",
    opens: Array.from({ length: 30 }, () => ({
      net: "POWER",
      endpoints: [
        { x: 1, y: 2, layers: ["F.Cu"] },
        { x: 3, y: 4, layers: ["B.Cu"] },
      ],
    })),
  });
  expect(message.match(/Open POWER:/g)).toHaveLength(8);
  expect(message).toContain("22 more open connections");
  expect(message).toContain("(1,2 F.Cu) → (3,4 B.Cu)");
  expect(message).toContain("Full detail: edit/proof.json");
  expect(message).toContain("over limit");
  expect(message).not.toContain("complete pair evidence");
  const line = message.split("\n").find((l) => l.startsWith("Accept measured"))!;
  const call = JSON.parse(line.slice(line.indexOf("{")));
  expect(call.candidate).toBe('edit/"quoted"');
  expect(call.plan.id).toBe('plan"id');
  expect(call.plan.allow_pair_change.pairs).toEqual([
    ["A_P", "A_N"],
    ["B_P", "B_N"],
  ]);
  expect(call.plan.allow_narrower.nets).toEqual(["POWER"]);
  expect(message.match(/Next steps/g)).toHaveLength(1);
  expect(message.match(/"allow_pair_change"/g)).toHaveLength(1);
  expect(message).not.toContain("CANDIDATE_FOLDER");
  expect(message.length).toBeLessThan(4000);
});
