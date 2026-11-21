import { editLedgerFile } from "../src/edit/ledger";
import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Bench, copyBoardFolder } from "../src/lastmile/bench";
import { createScorer } from "../src/lastmile/scoring";
import { gate } from "../src/lastmile/gate";

import type { EditLedger } from "../src/edit/measurements";
import type { OperationInputs } from "../src/operation-input-types";
const board = (w: number) =>
  `(kicad_pcb (version 20260101) (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (segment (start 0 0) (end 10 0) (width ${w}) (layer "F.Cu") (net "SUPPLY")))`;
const ledger: EditLedger = {
  plan: { id: "keep" },
  impact: {} as never,
  applied: { swaps: [], adds: [], net_changes: [] } as never,
  scope: { version: 1, nets: ["SUPPLY"], repair_widths: { SUPPLY: { width: 0.5, minimum: 0.2 } } },
};
const req = {
  acceptance: {
    stack_policy: {
      copper_layers: ["F.Cu", "B.Cu"],
      plane_layers: [],
      ground_net: "GND",
      via_spans: { through: ["F.Cu", "B.Cu"] },
    },
    net_classes: { classes: {}, neck_allowance: "0 mm" },
  },
  mechanical: { anchors: [] },
  circuit: { components: [] },
  heights: {},
} as unknown as OperationInputs;
test("edit width finding participates in try, status, and step acceptance", async () => {
  const d = await mkdtemp(join(tmpdir(), "lastmile-keep-"));
  try {
    const src = join(d, "src");
    await mkdir(join(src, "before"), { recursive: true });
    await writeFile(join(src, "board.kicad_pcb"), board(0.2));
    await writeFile(join(src, "before/board.kicad_pcb"), board(0.5));
    await writeFile(join(src, "edit.json"), JSON.stringify(ledger));
    const scorer = createScorer(req, async () => ({ violations: [], unconnected: [], parity: 0 }));
    const { bench, line } = await Bench.create(join(d, "ws"), src, "board.kicad_pcb", {
      scorer,
      engine: {
        async run(_step, input) {
          await copyBoardFolder(input.cur, input.out);
          await writeFile(join(input.out, input.pcb), board(0.5));
          return { dir: input.out };
        },
      },
    });
    expect(line).toContain("open 0");
    const status=bench.statusLines().join("\n");
    expect(status).not.toContain("Advice:");
    const r = await bench.try(["a7"], { budget: 10 });
    expect(r.accepted).toBeNull(); // width history alone does not force a step
    await bench.acceptDir(r.candidates[0]!.dir!);
    expect(r.lines.join("\n")).toContain("open 0");
    const fixed = await scorer.score(bench.dir, "board.kicad_pcb", { parity: false });
    await writeFile(join(bench.dir, "board.kicad_pcb"), board(0.2));
    const bad = await scorer.score(bench.dir, "board.kicad_pcb", { parity: false });
    expect(gate({ ...bad.figures, open: 0 }, { ...fixed.figures, open: 1 })).toEqual([]);
    expect(bad.figures.keep).toBeUndefined();
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

test("a7 actually selects keep-width copper even with no power requirement", async () => {
  const { ripStep } = await import("../src/lastmile/rip");
  const d = await mkdtemp(join(tmpdir(), "keep-rip-"));
  try {
    const src = join(d, "src");
    await mkdir(join(src, "before"), { recursive: true });
    await writeFile(join(src, "board.kicad_pcb"), board(0.2));
    await writeFile(join(src, "before/board.kicad_pcb"), board(0.5));
    await writeFile(join(src, "edit.json"), JSON.stringify(ledger));
    await createScorer(req, async () => ({ violations: [], unconnected: [], parity: 0 })).score(
      src,
      "board.kicad_pcb",
      { parity: false },
    );
    const result = await ripStep({
      cur: src,
      out: join(d, "out"),
      pcb: "board.kicad_pcb",
      args: ["--a7"],
      req,
    });
    expect(result.nets).toEqual([]);
    expect(result.by_reason["keep-width"]).toBeUndefined();
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

test("edit allowances invalidate cached scores on reopen", async () => {
  const d = await mkdtemp(join(tmpdir(), "keep-cache-"));
  try {
    const src = join(d, "src");
    await mkdir(join(src, "before"), { recursive: true });
    await writeFile(join(src, "board.kicad_pcb"), board(0.2));
    await writeFile(join(src, "before/board.kicad_pcb"), board(0.5));
    await writeFile(join(src, "edit.json"), JSON.stringify(ledger));
    const deps = {
      scorer: createScorer(req, async () => ({ violations: [], unconnected: [], parity: 0 })),
      engine: {} as never,
    };
    const ws = join(d, "ws");
    const { bench } = await Bench.create(ws, src, "board.kicad_pcb", deps);
    expect(bench.figures.keep).toBeUndefined();
    await writeFile(
      (await editLedgerFile(bench.dir))!,
      JSON.stringify({
        ...ledger,
        plan: {
          ...ledger.plan,
          allow_narrower: { nets: ["SUPPLY"], reason: "owner accepts measured change" },
        },
      }),
    );
    const reopened = await Bench.open(ws, deps);
    expect(reopened.figures.keep).toBeUndefined();
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

test("inferred preserved pairs are reported and targeted by tighten without an A8 requirement", async () => {
  const { identifyEditPairs, measureEditPair } = await import("../src/edit/pairs");
  const { runTighten } = await import("../src/lastmile/tighten");
  const pairBoard = (y: number) =>
    `(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) ${[0, 20].map((x, i) => `(footprint "x" (layer "F.Cu") (at ${x} 0) (property "Reference" "J${i}") (pad "1" smd rect (at 0 0) (size .2 .2) (layers "F.Cu") (net "X_P")) (pad "2" smd rect (at 0 .4) (size .2 .2) (layers "F.Cu") (net "X_N")))`).join("")} (segment (start 0 0) (end 20 0) (width .2) (layer "F.Cu") (net "X_P") (uuid "00000000-0000-4000-8000-000000000001")) (segment (start 0 ${y}) (end 20 ${y}) (width .2) (layer "F.Cu") (net "X_N") (uuid "00000000-0000-4000-8000-000000000002")))`;
  const before = pairBoard(0.4),
    now = pairBoard(0.9).replace(/\)$/, '(segment (start 20 0) (end 22 0) (width .2) (layer "F.Cu") (net "X_P") (uuid "00000000-0000-4000-8000-000000000003")))'),
    pairs = identifyEditPairs(before);
  expect(pairs).toHaveLength(1);
  const receipt: EditLedger = {
    ...ledger,
    applied: { ...ledger.applied, before: { A1_connectivity: true } as never },
    scope: { version: 1, nets: ["X_P", "X_N"], pairs, repair_widths: {} },
  };
  const d = await mkdtemp(join(tmpdir(), "keep-pair-"));
  try {
    const src = join(d, "src");
    await mkdir(join(src, "before"), { recursive: true });
    await writeFile(join(src, "board.kicad_pcb"), now);
    await writeFile(join(src, "before/board.kicad_pcb"), before);
    await writeFile(join(src, "edit.json"), JSON.stringify(receipt));
    const drc = async () => ({ violations: [], unconnected: [], parity: 0 });
    const scored = await createScorer(req, drc).score(src, "board.kicad_pcb", { parity: false });
    expect(scored.figures.a8).toBe(0);
    expect(measureEditPair(now,pairs[0]!).skew).toBeGreaterThan(measureEditPair(before,pairs[0]!).skew);
    expect(scored.figures.keep).toBeUndefined();

    expect(scored.a8.toReroute).toEqual([]);
    const result = await runTighten({
      step: { type: "pairfix", args: ["--pairs", "^X_P$"] },
      input: {
        cur: src,
        out: join(d, "out"),
        start: src,
        pcb: "board.kicad_pcb",
        signal: new AbortController().signal,
      },
      req,
      drc,
    });
    expect("error" in result).toBe(false);
    const after = await readFile(join(d, "out/board.kicad_pcb"), "utf8");
    expect(measureEditPair(after, pairs[0]!).coupled).toBeGreaterThan(
      measureEditPair(now, pairs[0]!).coupled,
    );
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

test("a narrow reconnection remains actionable; allowances on its canonical candidate refresh the workspace", async () => {
  const { updateCandidateAllowances } = await import("../src/edit/allowances");
  const d = await mkdtemp(join(tmpdir(), "keep-trade-"));
  try {
    const src = join(d, "src");
    await mkdir(join(src, "before"), { recursive: true });
    await writeFile(join(src, "before/board.kicad_pcb"), board(0.5));
    await writeFile(join(src, "board.kicad_pcb"), "(kicad_pcb)");
    await writeFile(join(src, "edit.json"), JSON.stringify(ledger));
    const drc = async ({ board: b }: { board: string }) => ({
      violations: [],
      parity: 0,
      unconnected: (await readFile(b, "utf8")).includes("SUPPLY")
        ? []
        : [
            {
              items: [
                { description: "Pad [SUPPLY]", pos: { x: 0, y: 0 } },
                { description: "Pad [SUPPLY]", pos: { x: 10, y: 0 } },
              ],
            },
          ],
    });
    const deps = {
      scorer: createScorer(req, drc),
      engine: {
        async run(_s: unknown, i: import("../src/lastmile/bench").StepInput) {
          await copyBoardFolder(i.cur, i.out);
          await writeFile(join(i.out, i.pcb), board(0.2));
          return { dir: i.out };
        },
      },
    };
    const ws = join(d, "ws"),
      { bench } = await Bench.create(ws, src, "board.kicad_pcb", deps);
    const tried = await bench.try(["finish"], { budget: 10 });
    expect(tried.accepted).toBe("finish");
    const reply = tried.lines.join("\n");
    expect(reply).toContain("open 0");
    expect(reply).toContain("folder ../ws/t1/finish");
    expect(reply).not.toContain("CANDIDATE_FOLDER");
    expect(reply).not.toContain("ORIGINAL_PLAN");
    await bench.undo();
    expect((await bench.acceptDir(tried.candidates[0]!.dir!)).ok).toBe(true);
    // The original candidate's receipt is the only source, even after atomic allowance writes.
    await updateCandidateAllowances(src, {
      id: "keep",
      allow_narrower: { nets: ["SUPPLY"], reason: "accept measured trade" },
    });
    expect((await Bench.open(ws, deps)).figures.keep).toBeUndefined();
    // The printed step folder is also a valid target for the same allowance update.
    await updateCandidateAllowances(bench.dir, {
      id: "keep",
      allow_narrower: { nets: ["SUPPLY"], reason: "confirmed trade" },
    });
    expect(
      JSON.parse(await readFile(join(src, "edit.json"), "utf8")).plan.allow_narrower.reason,
    ).toBe("confirmed trade");
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

test("cached scoring serializes the shared start and invalidates on allowance changes", async () => {
  const d = await mkdtemp(join(tmpdir(), "keep-lock-"));
  try {
    await mkdir(join(d, "before"));
    await writeFile(join(d, "board.kicad_pcb"), board(0.2));
    await writeFile(join(d, "before/board.kicad_pcb"), board(0.5));
    await writeFile(join(d, "edit.json"), JSON.stringify(ledger));
    let calls = 0,
      active = 0,
      max = 0;
    const scorer = createScorer(req, async () => {
      calls++;
      active++;
      max = Math.max(max, active);
      await Bun.sleep(10);
      active--;
      return { violations: [], unconnected: [], parity: 0 };
    });
    await Promise.all([1, 2, 3].map(() => scorer.score(d, "board.kicad_pcb", { parity: false })));
    expect(calls).toBe(1);
    expect(max).toBe(1);
    await writeFile(
      join(d, "edit.json"),
      JSON.stringify({
        ...ledger,
        plan: { id: "keep", allow_narrower: { nets: ["SUPPLY"], reason: "accept" } },
      }),
    );
    const next = await Promise.all(
      [1, 2, 3].map(() => scorer.score(d, "board.kicad_pcb", { parity: false })),
    );
    expect(calls).toBe(2);
    expect(next[0]?.figures.keep).toBeUndefined();
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

test("a7 retains unchanged trunk copper on a net with a narrow repair", async () => {
  const { ripStep } = await import("../src/lastmile/rip");
  const d = await mkdtemp(join(tmpdir(), "keep-local-"));
  try {
    const src = join(d, "src");
    await mkdir(join(src, "before"), { recursive: true });
    const trunk = board(0.5).replace("(end 10 0)", "(end 8 0)");
    const now = trunk.replace(
      /\)$/,
      `(segment (start 8 0) (end 10 0) (width .2) (layer "F.Cu") (net "SUPPLY")))`,
    );
    await writeFile(join(src, "before/board.kicad_pcb"), board(0.5));
    await writeFile(join(src, "board.kicad_pcb"), now);
    await writeFile(join(src, "edit.json"), JSON.stringify(ledger));
    await createScorer(req, async () => ({ violations: [], unconnected: [], parity: 0 })).score(
      src,
      "board.kicad_pcb",
      { parity: false },
    );
    const result = await ripStep({
      cur: src,
      out: join(d, "out"),
      pcb: "board.kicad_pcb",
      args: ["--a7", "--no-prune"],
      req,
    });
    expect(result.by_reason["keep-width"]).toBeUndefined();
    expect(await readFile(join(d, "out/board.kicad_pcb"), "utf8")).toContain("(width 0.5)");
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});
