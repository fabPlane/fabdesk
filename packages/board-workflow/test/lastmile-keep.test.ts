import { editLedgerFile } from "../src/edit/ledger";
import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Bench, copyBoardFolder } from "../src/lastmile/bench";
import { createScorer } from "../src/lastmile/scoring";
import { gate } from "../src/lastmile/gate";
import { checkEditContract } from "../src/edit/contract";
import type { EditLedger } from "../src/edit/contract";
import type { Requirements } from "../src/requirements";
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
} as unknown as Requirements;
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
    expect(line).toContain("keep 0");
    const status = bench.statusLines().join("\n");
    expect(status).toContain("Advice:");
    expect(status).toContain("0.5 → 0.2 mm");
    expect(status.match(/Next steps/g)).toHaveLength(1);
    expect(status).toContain("keep.json");
    const r = await bench.try(["a7"], { budget: 10 });
    expect(r.accepted).toBeNull(); // width history alone does not force a step
    await bench.acceptDir(r.candidates[0]!.dir!);
    expect(r.lines.join("\n")).toContain("keep 0");
    const fixed = await scorer.score(bench.dir, "board.kicad_pcb", { parity: false });
    await writeFile(join(bench.dir, "board.kicad_pcb"), board(0.2));
    const bad = await scorer.score(bench.dir, "board.kicad_pcb", { parity: false });
    expect(gate({ ...bad.figures, open: 0 }, { ...fixed.figures, open: 1 })).toEqual([]);
    expect(bad.figures.keep?.violations).toEqual(
      checkEditContract(board(0.5), board(0.2), ledger).violations,
    );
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
    expect(result.nets).toEqual(["SUPPLY"]);
    expect(result.by_reason["keep-width"]).toBe(1);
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
    expect(bench.figures.keep?.advice).toHaveLength(1);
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
    expect(reopened.figures.keep?.violations).toEqual([]);
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

test("native keep findings use the same baseline and evidence as proof", async () => {
  const d = await mkdtemp(join(tmpdir(), "keep-native-"));
  try {
    await mkdir(join(d, "before"));
    const original = board(0.5),
      after = board(0.5)
        .replace("(end 10 0)", "(end 12 0)")
        .replace('(net "SUPPLY"))', '(net "SUPPLY") (uuid "dangling"))');
    await writeFile(join(d, "board.kicad_pcb"), after);
    await writeFile(join(d, "before/board.kicad_pcb"), original);
    await writeFile(
      join(d, "before-native-drc.json"),
      JSON.stringify({ violations: [], unconnected_items: [] }),
    );
    await writeFile(join(d, "edit.json"), JSON.stringify(ledger));
    const run = {
      violations: [
        {
          rule: "track_dangling",
          type: "track_dangling",
          description: "dangling",
          severity: "warning",
          items: [{ uuid: "dangling", description: "Track [SUPPLY]" }],
        },
      ],
      unconnected: [],
      parity: 0,
    };
    const { scoreKeep } = await import("../src/lastmile/keep");
    const { boardDigest } = await import("../src/edit/native-cleanup");
    expect((await scoreKeep(d, "board.kicad_pcb", after, run))?.violations).toEqual(
      checkEditContract(original, after, ledger, {
        before: { violations: [], unconnected_items: [] },
        after: { violations: run.violations, unconnected_items: [] },
        board_sha256: boardDigest(after),
      }).violations,
    );
    expect(
      (await scoreKeep(d, "board.kicad_pcb", after, run))?.advice?.some(
        (v) => v.kind === "leftover",
      ),
    ).toBe(true);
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
    expect(scored.figures.keep?.advice?.find(v=>v.kind==="pair")?.next?.tune).toBe("tighten:^X_P$");
    expect(scored.figures.keep?.advice?.some((v) => v.kind === "pair")).toBe(true);
    expect(scored.a8.toReroute).toContainEqual(["X_P", "X_N"]);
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

test.skipIf(!process.env.FABDESK_KICAD_QA_BOARD)(
  "public KiCad QA copper: same keep finding, width selection, repair gain",
  async () => {
    const { nameCopperNets } = await import("../src/layout/text");
    const { topLevelSpans } = await import("../src/sexpr");
    const { parseBoard } = await import("../src/board");
    const { recordRepairWidths } = await import("../src/edit/repair-width");
    const { ripStep } = await import("../src/lastmile/rip");
    const original = nameCopperNets(
      (await readFile(process.env.FABDESK_KICAD_QA_BOARD!, "utf8")).replace(
        /^  \(net /gm,
        "\t(net ",
      ),
    ).text;
    const net = parseBoard(original).segments.find((s) => s.net)?.net;
    expect(net).toBeTruthy();
    let narrow = original;
    for (const span of topLevelSpans(original, "segment").reverse()) {
      const raw = original.slice(span.start, span.end);
      if (raw.includes(`(net ${JSON.stringify(net)})`))
        narrow =
          narrow.slice(0, span.start) +
          raw.replace(/\(width [^)]+\)/, "(width 0.1)") +
          narrow.slice(span.end);
    }
    expect(narrow).not.toBe(original);
    const receipt: EditLedger = {
      ...ledger,
      scope: {
        version: 1,
        nets: [net!],
        repair_widths: recordRepairWidths(original, "(kicad_pcb)", [net!]),
      },
    };
    const d = await mkdtemp(join(tmpdir(), "keep-public-qa-"));
    try {
      const src = join(d, "src");
      await mkdir(join(src, "before"), { recursive: true });
      await writeFile(join(src, "before/board.kicad_pcb"), original);
      await writeFile(join(src, "board.kicad_pcb"), narrow);
      await writeFile(join(src, "edit.json"), JSON.stringify(receipt));
      const scorer = createScorer(req, async () => ({
        violations: [],
        unconnected: [],
        parity: 0,
      }));
      const bad = await scorer.score(src, "board.kicad_pcb", { parity: false });
      expect(bad.figures.a7).toBe(0);
      expect(bad.figures.keep?.violations).toEqual(
        checkEditContract(original, narrow, receipt).violations,
      );
      expect(bad.figures.keep?.violations.some((v) => v.kind === "width")).toBe(true);
      const ripped = await ripStep({
        cur: src,
        out: join(d, "ripped"),
        pcb: "board.kicad_pcb",
        args: ["--a7"],
        req,
      });
      expect(ripped.nets).toContain(net!);
      await writeFile(join(src, "board.kicad_pcb"), original);
      const fixed = await scorer.score(src, "board.kicad_pcb", { parity: false });
      expect(fixed.figures.keep?.violations).toEqual([]);
      expect(gate(fixed.figures, bad.figures)).toEqual([]);
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  },
);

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
    expect(reply).toContain('"id":"keep"');
    expect(reply).toContain(bench.dir);
    expect(reply).not.toContain("CANDIDATE_FOLDER");
    expect(reply).not.toContain("ORIGINAL_PLAN");
    await bench.undo();
    expect((await bench.acceptDir(tried.candidates[0]!.dir!)).ok).toBe(true);
    // The original candidate's receipt is the only source, even after atomic allowance writes.
    await updateCandidateAllowances(src, {
      id: "keep",
      allow_narrower: { nets: ["SUPPLY"], reason: "accept measured trade" },
    });
    expect((await Bench.open(ws, deps)).figures.keep?.violations).toEqual([]);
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
    expect(next[0]?.figures.keep?.violations).toEqual([]);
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
    expect(result.by_reason["keep-width"]).toBe(1);
    expect(await readFile(join(d, "out/board.kicad_pcb"), "utf8")).toContain("(width 0.5)");
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

test("scoring removes only native dangling copper that proof cleanup would remove", async () => {
  const { boardDigest } = await import("../src/edit/native-cleanup");
  const d = await mkdtemp(join(tmpdir(), "keep-cleanup-"));
  try {
    await mkdir(join(d, "before"));
    const before = board(0.5);
    const stub =
      '(segment (start 20 0) (end 21 0) (width .5) (layer "F.Cu") (net "SUPPLY") (uuid "stray"))';
    await writeFile(join(d, "before/board.kicad_pcb"), before);
    await writeFile(join(d, "board.kicad_pcb"), before.replace(/\)$/, stub + ")"));
    await writeFile(join(d, "edit.json"), JSON.stringify(ledger));
    await writeFile(
      join(d, "before-native-drc.json"),
      JSON.stringify({ violations: [], unconnected_items: [] }),
    );
    const scored = await createScorer(req, async ({ board: b }) => {
      const text = await readFile(b, "utf8");
      return {
        violations: [],
        unconnected: [],
        parity: 0,
        nativeEvidence: {
          violations: text.includes('"stray"')
            ? [
                {
                  type: "track_dangling",
                  severity: "warning",
                  items: [{ uuid: "stray", description: "Track [SUPPLY]" }],
                },
              ]
            : [],
          unconnected_items: [],
        },
      };
    }).score(d, "board.kicad_pcb", { parity: false });
    expect(scored.figures.keep?.advice?.some(v=>v.kind==="leftover")).toBe(true);
    expect(scored.figures.keep?.violations.some(v=>v.kind==="leftover")).toBe(false);
    expect(await readFile(join(d,"board.kicad_pcb"),"utf8")).toContain('"stray"');
    expect(scored.cleanupCandidate).toBeDefined();
    expect(await readFile(join(scored.cleanupCandidate!,"board.kicad_pcb"),"utf8")).not.toContain('"stray"');
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

test("cleanup siblings are terminal even when native scoring reports a leftover again",async()=>{
 const {readdir}=await import("node:fs/promises");
 const {basename}=await import("node:path");
 const parent=await mkdtemp(join(tmpdir(),"cleanup-once-")),src=join(parent,"source-cleanup-old-cleanup-older");
 const before=board(.5),stub='(segment (start 20 0) (end 21 0) (width .5) (layer "F.Cu") (net "SUPPLY") (uuid "stray"))';
 const dirty=before.replace(/\)$/,stub+")");
 let calls=0;
 const scorer=createScorer(req,async()=>{
  if(++calls>24) throw Error("unbounded cleanup measurement");
  return {violations:[],unconnected:[],parity:0,nativeEvidence:{violations:[{type:"track_dangling",severity:"warning",items:[{uuid:"stray",description:"Track [SUPPLY]"}]}],unconnected_items:[]}};
 });
 try {
  await mkdir(join(src,"before"),{recursive:true});
  await writeFile(join(src,"before/board.kicad_pcb"),before);
  await writeFile(join(src,"board.kicad_pcb"),dirty);
  await writeFile(join(src,"edit.json"),JSON.stringify(ledger));
  await writeFile(join(src,"before-native-drc.json"),JSON.stringify({violations:[],unconnected_items:[]}));
  const start=Date.now(),sc=await scorer.score(src,"board.kicad_pcb",{parity:false});
  expect(sc.cleanupCandidate).toBeDefined();
  expect(basename(sc.cleanupCandidate!).match(/-cleanup-/g)).toHaveLength(1);
  await writeFile(join(sc.cleanupCandidate!,"board.kicad_pcb"),dirty);
  expect((await scorer.score(sc.cleanupCandidate!,"board.kicad_pcb",{parity:true})).cleanupCandidate).toBeUndefined();
  expect((await readdir(parent)).filter(n=>n!==basename(src))).toHaveLength(1);
  const {bench}=await Bench.create(join(parent,"ws"),src,"board.kicad_pcb",{scorer,engine:{run:async(_s,i)=>{await copyBoardFolder(i.cur,i.out);return {dir:i.out};}}});
  for(let attempt=0;attempt<3;attempt++) {
    const result=await bench.try(["finish"],{noAccept:true});
    for(const c of result.candidates) if(c.dir?.includes("-cleanup-")) {
      expect(basename(c.dir).match(/-cleanup-/g)).toHaveLength(1);
      expect(Buffer.byteLength(basename(c.dir))).toBeLessThan(220);
    }
  }
  expect(Date.now()-start).toBeLessThan(3000);
 } finally {await rm(parent,{recursive:true,force:true});}
});
