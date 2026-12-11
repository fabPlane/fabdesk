import { fabPcbFixture } from "./vendor-fixtures";
import { test, expect } from "bun:test";
import { recordEditScope } from "../src/edit/measurements";
import { preEditOpenNets } from "../src/edit/open-baseline";
import { boardDigest } from "../src/edit/native-cleanup";
import { impact } from "../src/edit/impact";




import { onboard } from "./native-fixture";
import { loadEditEnv } from "../src/edit/env";
import { updateCandidateAllowances } from "../src/edit/allowances";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BOARD, PRO, SHEET } from "./edit-fixture";
const pad = (r: string, x: number, y = 0, n = "X_P") =>
  `(footprint "X" (at ${x} ${y}) (property "Reference" "${r}") (pad "1" smd circle (at 0 0) (size .2 .2) (layers "F.Cu") (net "${n}")))`;
const tr = (a: number, b: number, w = 0.4, n = "X_P", y = 0) =>
  `(segment (start ${a} ${y}) (end ${b} ${y}) (width ${w}) (layer "F.Cu") (net "${n}"))`;
const board = (s: string) => `(kicad_pcb ${s})`;
const ledger = (a: string, b: string): any => {
  const l: any = {
    plan: { id: "r2", also_change: { nets: ["X_P", "X_N"], reason: "routing" } },
    applied: { swaps: [], adds: [], net_changes: [], before: { A1_connectivity: false } },
    impact: {},
  };
  l.scope = recordEditScope(a, b, l);
  return l;
};
const ev = (after: string) => ({
  before: { unconnected_items: [{ items: [{ description: "Pad [X_P]" }] }] },
  after: {},
  board_sha256: boardDigest(after),
});
test("nested brackets retain the complete net name", () =>
  expect(
    preEditOpenNets(board(""), {
      unconnected_items: [{ items: [{ description: "Pad 1 [DATA[0]] of U1" }] }],
    }),
  ).toEqual(["DATA[0]"]));
