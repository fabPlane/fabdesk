import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { parseBoard } from "../src/board";

import { readProjectSettings } from "../src/project";
import { nameCopperNets } from "../src/layout/text";
import { recordEditScope } from "../src/edit/measurements";
import { identifyEditPairs, measureEditPair, pairAssessment } from "../src/edit/pairs";

const synthetic = `(kicad_pcb (layers (0 "F.Cu" signal) (2 "B.Cu" signal))
${[0, 20].map((x, i) => `(footprint "connector" (layer "F.Cu") (at ${x} 0) (property "Reference" "J${i}")
  (pad "1" smd circle (at 0 0) (size .2 .2) (layers "F.Cu") (net "X_P"))
  (pad "2" smd circle (at 0 .4) (size .2 .2) (layers "F.Cu") (net "X_N")))`).join("")}
(segment (start 0 0) (end 20 0) (width .2) (layer "F.Cu") (net "X_P"))
(segment (start 0 .4) (end 20 .4) (width .2) (layer "F.Cu") (net "X_N")))`;
const publicBoard = nameCopperNets(readFileSync(new URL("../../../vendor/fab_pcb/e2e/fixtures/boards/stickhub/StickHub.kicad_pcb", import.meta.url), "utf8")).text.replace(/\(net \d+\)(\s*)\(net_name "([^"\n]*)"\)/g, '(net "$2")$1(net_name "$2")').trimEnd();
const ledger: any = { plan: { id: "limits" }, impact: {}, applied: { swaps: [], adds: [], net_changes: [], before: { A1_connectivity: true } } };

test("missing limits use Fabdesk guidance; a short pair respects the coupling applicability threshold", () => {
  const pair = identifyEditPairs(synthetic)[0]!;
  const before = measureEditPair(synthetic, pair);
  const after = { ...before, coupled: .1, skew: .5 };
  expect(pairAssessment(pair, before, after)).not.toContain("max ");
  pair.limits_derived = false;
  pair.limits = { skew_max_mm: .5, coupled_share_min: .6, coupling_applies_from_mm: 30 };
  expect(pairAssessment(pair, before, after)).toContain("within limit");
  expect(pairAssessment(pair, before, after)).toContain("limit not applicable at this length");
  pair.limits.coupling_applies_from_mm = 20;
  expect(pairAssessment(pair, before, after)).toContain("over limit (below minimum)");
});

test("only worsened metrics appear; via balance is measured only", () => {
  const pair = identifyEditPairs(synthetic)[0]!;
  const before = measureEditPair(synthetic, pair);
  const summary = pairAssessment(pair, before, { ...before, skew: 1, coupled: .1, imbalance: 1 });
  expect(summary).not.toContain("no requirement limit");
  expect(summary).toContain("via balance: measured only");
  expect(pairAssessment(pair, before, { ...before, imbalance: 1 })).not.toContain("skew");
  expect(pairAssessment(pair, before, { ...before, skew: 1 })).not.toContain("coupled share");
});
