import { fabPcbFixture } from "./vendor-fixtures";
import { test, expect } from "bun:test";
import { checkEditContract, recordEditScope } from "../src/edit/contract";
import { preEditOpenNets } from "../src/edit/open-baseline";
import { boardDigest } from "../src/edit/native-cleanup";
import { manufacturingChanges } from "../src/edit/manufacturing";
import { impact } from "../src/edit/impact";
import { onboard } from "../src/onboard";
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
test("open-net details stay in file; routing notes are bounded", () => {
  const ns = Array.from({ length: 111 }, (_, i) => `N${i}`);
  const r = checkEditContract(
    board(""),
    board(""),
    { ...ledger(board(""), board("")), scope: { version: 1, nets: ns } },
    {
      before: { unconnected_items: ns.map((net) => ({ items: [{ net }] })) },
      after: {},
      board_sha256: boardDigest(board("")),
    },
  );
  expect(r.routing_notes!.length).toBeLessThan(4);
  expect(JSON.stringify(r)).toContain("N110");
});
test("one missing connection preserves the connected branch width", () => {
  const a = board(pad("J1", 0) + pad("J2", 10) + pad("J3", 20) + tr(0, 10));
  const b = a.replace(tr(0, 10), tr(0, 10, 0.2)) + "";
  expect(
    checkEditContract(a, b, ledger(a, a), ev(b)).advice?.some((v) => v.kind === "width"),
  ).toBe(true);
});
test("a cut pair needs native baseline evidence even when the ledger claims opens", () => {
  const a = board(
    pad("J1", 0) +
      pad("J2", 20) +
      pad("J1N", 0, 0.6, "X_N") +
      pad("J2N", 20, 0.6, "X_N") +
      tr(0, 20) +
      tr(0, 20, 0.4, "X_N", 0.6),
  );
  const b = a.replace(tr(0, 20), tr(0, 12));
  const l = ledger(a, b);
  l.scope.requirement_nets = ["X_P"];
  expect(checkEditContract(a, b, l).advice?.some(v=>v.kind==="pair_baseline")).toBe(true);
});
test("plain bench manufacturing fixes are bench calls", () => {
  const a = board(pad("J1", 0));
  const b =
    a.slice(0, -1) + '(via (at 0 0) (size .6) (drill .3) (layers "F.Cu" "B.Cu") (net "X_P")))';
  const r = manufacturingChanges(a, b);
  expect(r[0]?.detail).toContain("board_route");
  expect(r[0]?.detail).not.toContain("board_edit");
});
test("owner may forbid setup imports at impact and proof", async () => {
  const d = await mkdtemp(join(tmpdir(), "owner-r2-"));
  try {
    await writeFile(join(d, "board.kicad_pcb"), BOARD);
    await writeFile(join(d, "board.kicad_pro"), PRO);
    await writeFile(join(d, "board.kicad_sch"), SHEET);
    await onboard(d, { name: "r2" });
    const env = await loadEditEnv(d);
    (env.req.acceptance as any).edit_policy = { forbid_choices: ["stack.board_setup"] };
    const plan: any = {
      id: "r2",
      stack: {
        copper_source: "copy.kicad_pcb",
        board_setup: { sections: ["stackup"], reason: "supplier" },
      },
    };
    await writeFile(join(d, "copy.kicad_pcb"), BOARD);
    expect(() => impact(plan, env)).toThrow("forbid_choices");
    await writeFile(join(d, "edit.json"), JSON.stringify({ ...ledger(BOARD, BOARD), plan }));
    await expect(
      updateCandidateAllowances(d, { id: "r2" }, { forbid_choices: ["stack.board_setup"] }),
    ).rejects.toThrow("forbid_choices");
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});
test("open branch repair may use requirements while the connected trunk is retained", () => {
  const a = board(pad("J1", 0) + pad("J2", 10) + pad("J3", 20) + tr(0, 10));
  const b = a.slice(0, -1) + tr(10, 20, 0.2) + ")";
  expect(checkEditContract(a, b, ledger(a, a), ev(b)).pass).toBe(true);
});
test("connected partner cannot gain copper length merely because its mate was open", () => {
  const a = board(
    pad("J1", 0) +
      pad("J2", 20) +
      pad("J1N", 0, 0.6, "X_N") +
      pad("J2N", 20, 0.6, "X_N") +
      tr(0, 20) +
      tr(0, 20, 0.4, "X_N", 0.6),
  );
  const b = a.replace(tr(0, 20, 0.4, "X_N", 0.6), tr(0, 22, 0.4, "X_N", 0.6));
  expect(
    checkEditContract(a, b, ledger(a, a), ev(b)).advice?.some((v) => v.kind === "pair"),
  ).toBe(true);
});
test("public pic_programmer connected paths retain width when another connection is reported open", async () => {
  const { readFile } = await import("node:fs/promises");
  const { nameCopperNets } = await import("../src/layout/text");
  const { parseBoard } = await import("../src/board");
  const a = nameCopperNets(
    await readFile(fabPcbFixture("pic_programmer", "pic_programmer.kicad_pcb"), "utf8"),
  ).text;
  const model = parseBoard(a);
  const net = model.pads
    .map((p) => p.net)
    .find(
      (n) =>
        model.pads.filter((p) => p.net === n).length >= 3 &&
        model.pads.filter((p) => p.net === n).length <= 8 &&
        model.segments.some((s) => s.net === n),
    )!;
  expect(net).toBeDefined();
  const { topLevelSpans } = await import("../src/sexpr");
  let b = a;
  for (const s of topLevelSpans(a, "segment").reverse()) {
    const t = a.slice(s.start, s.end);
    if (t.includes(`(net "${net}")`))
      b = b.slice(0, s.start) + t.replace(/\(width [^)]+\)/, "(width .01)") + b.slice(s.end);
  }
  const l = ledger(a, b);
  l.scope.nets = [net];
  const evidence = { ...ev(b), before: { unconnected_items: [{ items: [{ net }] }] } };
  expect(checkEditContract(a, b, l, evidence).advice?.some((v) => v.kind === "width")).toBe(
    true,
  );
});
