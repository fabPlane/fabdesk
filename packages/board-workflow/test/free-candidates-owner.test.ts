import { expect, test } from "bun:test";
import { resolveSaveRules } from "../src/save/provenance";
import { measureOwnerRules } from "../src/save/measure-owner";
import { checkEditContract, recordEditScope, editContractMessage } from "../src/edit/contract";
import { evaluateSave } from "../src/save/evaluate";
const track = (net: string, y: number, w = 0.2) =>
  `(segment (start 0 ${y}) (end 20 ${y}) (width ${w}) (layer "F.Cu") (net "${net}"))`;
const board = (y: number) =>
  `(kicad_pcb (layers (0 "F.Cu" signal) (2 "B.Cu" signal)) ${track("X_P", 0)} ${track("X_N", y)})`;
const pads = [0, 20]
  .map(
    (x, i) =>
      `(footprint "x" (at ${x} 0) (property "Reference" "J${i}") (pad "1" smd rect (at 0 0) (size .2 .2) (layers "F.Cu") (net "X_P")) (pad "2" smd rect (at 0 .4) (size .2 .2) (layers "F.Cu") (net "X_N")))`,
  )
  .join("");
const before = board(0.4).slice(0, -1) + pads + ")",
  after = board(4).slice(0, -1) + pads + ")";
const sources = {
  requirements: {
    net_classes: {
      classes: {
        D: { pairs: [["X_P", "X_N"]], min_coupled_share: 0.5, coupling_applies_from_mm: 7 },
      },
    },
  },
};
test("default coupling below minimum is proof/save advice; confirmed owner minimum blocks with its source", async () => {
  const ledger: any = {
    plan: { id: "x" },
    applied: { swaps: [], adds: [], net_changes: [], before: { A1_connectivity: true } },
    impact: {},
  };
  ledger.scope = recordEditScope(before, before, ledger);
  const rules = resolveSaveRules(sources);
  const result = checkEditContract(before, after, ledger);
  expect(result.pass).toBe(true);
  expect(editContractMessage(result)).toContain("Advice:");
  expect(result.advice?.some((v) => v.kind === "pair" && v.detail.includes("coupled share"))).toBe(
    true,
  );
  const path = "requirements/net_classes/classes/D/min_coupled_share";
  const confirmed = resolveSaveRules(sources, {
    [path]: { source: "owner request: keep coupling >= 0.5", value: 0.5, confirmed: true },
  });
  const limited = checkEditContract(before, after, ledger, undefined, undefined, {
    rules: confirmed,
    sources,
  });
  expect(limited.pass).toBe(false);
  expect(limited.violations[0]?.subject).toContain("owner request");
  for (const rs of [rules, confirmed]) {
    const bundle = {
      pcb: "board.kicad_pcb",
      files: { "board.kicad_pcb": after, "board.kicad_pro": "{}" },
    };
    const native = {
      version: "test",
      measure: async () => ({ violations: [], unconnected_items: [], filledBoard: after }),
    };
    const saved = await evaluateSave(
      bundle,
      bundle,
      {
        requestedNets: [],
        sourceFresh: true,
        rules: rs,
        measurements: measureOwnerRules(before, after, rs, sources),
      },
      native,
    );
    expect(saved.verdict).toBe(rs === rules ? "saveable" : "not-saveable");
  }
});
test("owner freeze and minimum width cannot be waived by default allowance flags", () => {
  const src = {
    requirements: {
      frozen_nets: ["X_P"],
      net_classes: { classes: { D: { nets: ["X_N"], track_width_min: 0.3 } } },
    },
  };
  const confirmations = Object.fromEntries(
    [
      ["requirements/frozen_nets", ["X_P"]],
      ["requirements/net_classes/classes/D/track_width_min", 0.3],
    ].map(([p, value]) => [p, { value, source: "owner drawing rev A", confirmed: true }]),
  );
  const rules = resolveSaveRules(src, confirmations);
  const ledger: any = {
    plan: {
      id: "x",
      also_change: { nets: ["X_P"], reason: "tradeoff" },
      allow_narrower: { nets: ["X_N"], reason: "tradeoff" },
    },
    scope: { version: 1, nets: ["X_P", "X_N"] },
    applied: { swaps: [], adds: [], net_changes: [] },
    impact: {},
  };
  const changed = after.replace("(start 0 0)", "(start 1 0)");
  expect(checkEditContract(before, changed, ledger).pass).toBe(true);
  const r = checkEditContract(before, changed, ledger, undefined, undefined, {
    rules,
    sources: src,
  });
  expect(r.violations.filter((v) => v.kind === "owner_rule")).toHaveLength(2);
  expect(editContractMessage(r)).toContain("owner drawing rev A");
});
