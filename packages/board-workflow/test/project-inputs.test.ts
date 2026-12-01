import {parseBoard} from "../src/board";
import { test, expect } from "bun:test";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signalLayers, boardPlan } from "../src/layout/plan";
import { writeNetclasses } from "../src/layout/score";
import { resolvePairLimits } from "../src/pair-limits";
import { readProjectInputs } from "../src/project-inputs";

test("native operation inputs: KiCad power layers are plane layers, locks are flags, pair geometry is from class", async () => {
  const d = await mkdtemp(join(tmpdir(), "project-inputs-"));
  try {
    await writeFile(
      join(d, "b.kicad_pcb"),
      `(kicad_pcb (layers (0 "F.Cu" signal) (2 "In1.Cu" power) (4 "In2.Cu" signal) (31 "B.Cu" signal)) (net 1 "USB_DP") (net 2 "USB_DN") (footprint "x" (layer "F.Cu") (at 0 0) (property "Reference" "J1") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "USB_DP"))) (footprint "x" (layer "F.Cu") (at 10 0) (property "Reference" "R5") (locked yes) (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 2 "USB_DN"))) (zone (net 1) (net_name "USB_DP") (layer "In1.Cu")))`,
    );
    await writeFile(
      join(d, "b.kicad_pro"),
      JSON.stringify({
        net_settings: {
          classes: [
            { name: "Default", track_width: 0.2, diff_pair_width: 0.31, diff_pair_gap: 0.17 },
          ],
        },
        board: { design_settings: { rules: { min_clearance: 0 } } },
      }),
    );
    const f = await readProjectInputs(d);
    expect(f.copperLayers).toEqual(["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"]);
    expect(f.lockedFootprints).toEqual(["R5"]);
    expect(f.zones["In1.Cu"]).toEqual(["USB_DP"]);
    expect(f.settings.minClearance).toBe(0);
    const req = f.operations;
    // In1.Cu is typed power in KiCad's layer table: a plane layer, kept free of tracks unless layers are given
    expect(f.planeLayers).toEqual([{ layer: "In1.Cu", net: "USB_DP", basis: "KiCad layer type power" }]);
    expect(req.acceptance.stack_policy.no_track_layers).toEqual(["In1.Cu"]);
    expect(signalLayers(req.acceptance)).toEqual(["F.Cu", "In2.Cu", "B.Cu"]);
    expect(signalLayers((await readProjectInputs(d, undefined, { layers: f.copperLayers })).operations.acceptance)).toEqual(f.copperLayers);
    expect(req.acceptance.stack_policy.ground_net).toBe("GND");
    const plan = boardPlan(
      {
        stages: [
          {
            name: "pairs",
            tool: "route_diff",
            each_pair_class: true,
            args: [
              "--layers",
              "@layers",
              "--track-width",
              "@pair-width",
              "--diff-pair-gap",
              "@pair-gap",
            ],
          },
        ],
      },
      req.acceptance,
    );
    expect(plan.stages[0]?.args).toEqual([
      "--layers",
      "F.Cu",
      "In2.Cu",
      "B.Cu",
      "--track-width",
      "0.31",
      "--diff-pair-gap",
      "0.17",
    ]);
    expect(resolvePairLimits("USB_DP", "USB_DN").limits.skew_max_mm).toBeUndefined();
    const before = await readFile(join(d, "b.kicad_pro"), "utf8");
    expect((await writeNetclasses(join(d, "b.kicad_pro"), req.acceptance)).changed).toBe(false);
    expect(await readFile(join(d, "b.kicad_pro"), "utf8")).toBe(before);
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

import { createScorer } from "../src/lastmile/scoring";
import { pairTuningSelection } from "../src/lastmile/tune-eligibility";
import { powerEscape } from "../src/power/escape";
import { scoreRoute } from "../src/layout/score";
import { fixedParts } from "../src/lastmile/engine";
import { skewPass } from "../src/lastmile/pairops";

const nativeBoard = `(kicad_pcb (version 20250114) (layers (0 "F.Cu" signal) (2 "B.Cu" signal))
 (footprint "X" (layer "F.Cu") (at 0 0) (property "Reference" "J1") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "X_P")))
 (footprint "X" (layer "F.Cu") (at 10 0) (property "Reference" "R5") (locked yes) (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "X_N")))
 (segment (start 0 0) (end 20 0) (width 0.2) (layer "F.Cu") (net "X_P") (uuid "p"))
 (segment (start 0 0.4) (end 10 0.4) (width 0.2) (layer "F.Cu") (net "X_N") (uuid "n")))`;
async function fixture(fn: (d: string) => Promise<void>) {
  const d = await mkdtemp(join(tmpdir(), "native-operations-"));
  try {
    await writeFile(join(d, "b.kicad_pcb"), nativeBoard);
    await writeFile(
      join(d, "b.kicad_pro"),
      JSON.stringify({
        net_settings: {
          classes: [
            { name: "Default", track_width: 0.2, diff_pair_width: 0.2, diff_pair_gap: 0.2 },
          ],
        },
      }),
    );
    await fn(d);
  } finally {
    await rm(d, { recursive: true, force: true });
  }
}
test("tuning without a target measures and changes nothing; explicit target acts", async () =>
  fixture(async (d) => {
    const f = await readProjectInputs(d);
    const pairs = Object.values(f.operations.acceptance.net_classes.classes).flatMap(
      (c) => c.pairs ?? [],
    );
    expect(pairs).toEqual([["X_P", "X_N"]]);
    const selected = pairTuningSelection(
      f.operations,
      null,
      new Map([
        ["X_P", 20],
        ["X_N", 10],
      ]),
    );
    expect(selected[0]?.skew).toEqual({
      canAct: false,
      reason: "no skew / length limit set in this project; give target_mm",
    });
    const ctx = {
      boardFile: join(d, "b.kicad_pcb"),
      outDir: join(d, "drc"),
      base: new Set<string>(),
      rounds: 12,
      drc: async () => ({ violations: [], unconnected: [], parity: 0 }),
      signal: new AbortController().signal,
      req: f.operations,
      stack: f.copperLayers,
      ground: "",
    };
    const specs = selected.map((s) => s.pair);
    const unchanged = await skewPass(nativeBoard, specs, ctx);
    expect(unchanged.text).toBe(nativeBoard);
    expect(unchanged.rep.message).toContain("give target_mm");
    expect(unchanged.rep.measurements).toEqual({ X_P: 20, X_N: 10 });
    const tuned = await skewPass(nativeBoard, specs, ctx, 0.1);
    expect(tuned.text).not.toBe(nativeBoard);
  }));
test("readable skew rule supplies the target; complex rule stays verbatim", async () =>
  fixture(async (d) => {
    await writeFile(
      join(d, "b.kicad_dru"),
      `(version 1) (rule "global skew" (constraint skew (max 0.4mm))) (rule "complex" (condition "A.hasNetclass('USB')") (constraint length (max 50mm))) (rule "gap" (constraint diff_pair_gap (min .12mm)))`,
    );
    const f = await readProjectInputs(d);
    expect(f.targetFor("X_P", "X_N")).toBe(0.4);
    expect(f.constraints.map((c) => c.rule)).toEqual(["global skew", "complex", "gap"]);
    expect(
      (await readProjectInputs(d, undefined, { target_mm: 0.05 })).targetFor("X_P", "X_N"),
    ).toBe(0.05);
  }));
test("scoring requires no requirement files, preserves native rule bytes, and measures per-net copper", async () =>
  fixture(async (d) => {
    await writeFile(join(d, "b.kicad_dru"), "(version 1) # preserve me\n");
    const pro = await readFile(join(d, "b.kicad_pro"), "utf8"),
      dru = await readFile(join(d, "b.kicad_dru"), "utf8");
    const req = (await readProjectInputs(d)).operations;
    const scored = await createScorer(req, async () => ({
      violations: [{ rule: "clearance", severity: "error", description: "KiCad text" }],
      unconnected: [],
      parity: 0,
    })).score(d, "b.kicad_pcb", { parity: false });
    expect(scored.figures.drc).toEqual({ clearance: 1 });
    expect(scored.summary).toEqual({});
    const record = JSON.parse(await readFile(join(d, ".lastmile", "acceptance.json"), "utf8"));
    expect(record.copper.X_P.length_mm).toBe(20);
    const out = await mkdtemp(join(tmpdir(), "native-score-"));
    try {
      await scoreRoute(
        { drc: async () => ({ violations: [], unconnected: 0, parity: 0 }) },
        req,
        "b",
        d,
        out,
        { kind: "as-is" },
      );
      expect(await readFile(join(out, "b.kicad_pro"), "utf8")).toBe(pro);
      expect(await readFile(join(out, "b.kicad_dru"), "utf8")).toBe(dru);
    } finally {
      await rm(out, { recursive: true, force: true });
    }
    expect([...(await fixedParts(req, join(d, "b.kicad_pcb")))]).toEqual(["R5"]);
  }));
test("power escape names missing width input", async () =>
  fixture(async (d) => {
    await writeFile(join(d, "b.kicad_pro"), "{}");
    const req = (await readProjectInputs(d)).operations;
    expect(() => powerEscape(nativeBoard, req.acceptance)).toThrow(
      "missing project class track_width; give nets and width",
    );
  }));

import { parseRipArgs, ripItems, ripContext, selectRip } from "../src/lastmile/rip";
test("native width selection uses project classes and pair selection uses KiCad findings", async () =>
  fixture(async (d) => {
    const req = (await readProjectInputs(d)).operations;
    const text = nativeBoard.replaceAll("(width 0.2)", "(width 0.1)");
    const drc = {
      violations: [],
      unconnected: [{ items: [{ description: "Pad [X_P]" }, { description: "Pad [X_P]" }] }],
    };
    const inp = { drc, acceptance: { results: { A8_pairs: { detail: {} } } } };
    const width = selectRip(text, ripItems(text), parseRipArgs(["--a7"]), inp, ripContext(req));
    expect(width.picked).toHaveLength(2);
    expect(width.byReason["project-class-width"]).toBe(2);
    const pair = selectRip(text, ripItems(text), parseRipArgs(["--a8"]), inp, ripContext(req));
    expect(pair.a8Nets).toEqual(["X_P"]);
  }));
test("multiple class memberships stay visible; conflicting dimensions are unresolved", async () =>
  fixture(async (d) => {
    await writeFile(
      join(d, "b.kicad_pro"),
      JSON.stringify({
        net_settings: {
          classes: [
            { name: "A", diff_pair_width: 0.2, diff_pair_gap: 0.2 },
            { name: "B", diff_pair_width: 0.3, diff_pair_gap: 0.2 },
          ],
          netclass_assignments: { X_P: ["A", "B"], X_N: ["A", "B"] },
        },
      }),
    );
    const f = await readProjectInputs(d);
    expect(f.perNet.X_P?.classes).toEqual(["A", "B"]);
    expect(f.perNet.X_P?.settings.diff_pair_width).toBeUndefined();
    expect(f.unresolved[0]).toContain("give pair width/gap");
  }));

import { adaptRoutingKeep } from "../src/edit/routing-keep";
test("native inputs replace stale receipt pair geometry and guessed targets", async () =>
  fixture(async (d) => {
    const req = (await readProjectInputs(d)).operations;
    const ledger: any = {
      plan: { id: "old" },
      scope: {
        nets: ["X_P", "X_N"],
        pairs: [
          {
            p: "X_P",
            n: "X_N",
            class: "old",
            w: 0.7,
            gap: 0.8,
            limits: { skew_max_mm: 2.5 },
            limits_derived: false,
          },
        ],
      },
    };
    const adapted = adaptRoutingKeep({ ledger, rules: {} }, "native", req);
    expect(adapted.pairs[0]?.w).toBe(0.2);
    expect(adapted.pairs[0]?.gap).toBe(0.2);
    expect(adapted.pairs[0]?.limits?.skew_max_mm).toBeUndefined();
  }));

test('fix 1: later applicable skew rule wins; uncertain applicability needs a target',async()=>fixture(async d=>{
 const rule=(name:string,max:number,condition='')=>`(rule "${name}" ${condition ? `(condition "${condition}")` : ''} (constraint skew (max ${max}mm)))`;
 for(const [a,b] of [[.01,50],[50,.01]]) {
  await writeFile(join(d,'b.kicad_dru'),rule('first',a!)+rule('last',b!));
  expect((await readProjectInputs(d)).targetFor('X_P','X_N')).toBe(b!);
 }
 await writeFile(join(d,'b.kicad_dru'),rule('global',.01)+rule('other',.1,"A.NetName == 'OTHER'")+rule('pair',5,"A.NetName == 'X_P'"));
 expect((await readProjectInputs(d)).targetFor('X_P','X_N')).toBe(5);
 await writeFile(join(d,'b.kicad_dru'),rule('global',.01)+rule('complex',50,"A.hasNetclass('USB')"));
 expect((await readProjectInputs(d)).targetFor('X_P','X_N')).toBeUndefined();
 expect((await readProjectInputs(d,undefined,{target_mm:2})).targetFor('X_P','X_N')).toBe(2);
}));
test('fix 2: unresolved native widths never regain a max-class floor; plan and agent widths win',async()=>fixture(async d=>{
 await writeFile(join(d,'b.kicad_pro'),JSON.stringify({board:{design_settings:{rules:{min_track_width:.05}}},net_settings:{classes:[{name:'A',track_width:.3},{name:'B',track_width:.8}],netclass_assignments:{X_P:['A','B']}}}));
 const req=(await readProjectInputs(d)).operations;
 const ledger:any={plan:{id:'x'},scope:{nets:['X_P'],repair_widths:{X_P:{width:.8,minimum:.8}}}};
 for(const args of [[],['--track-width','.1'],['--track-width=.1']]) {
  const out=adaptRoutingKeep({ledger,rules:{X_P:.8}},'krt',req,{name:'x',tool:'route',args});
  const emitted=out.stages.flatMap(s=>s.args??[]).join(' ');
  expect(emitted).not.toContain('0.8');
  if(args.length) expect(emitted).toContain('.1');
  else expect(emitted).not.toContain('--track-width');
 }
 expect(adaptRoutingKeep({ledger,rules:{X_P:.8}},'krt',req,{name:'x',tool:'route',args:[]},{net:'X_P',width:.1}).stages.flatMap(s=>s.args??[])).toContain('0.1');
}));

test('fix 4: replacing explicit fixed refs clears only their derived locks',async()=>fixture(async d=>{
 const {mkdir}=await import('node:fs/promises');const {configureFlowInputs}=await import('../src/layout/inputs');
 const ws=join(d,'.fabdesk/board/layout/ws');await mkdir(join(ws,'base'),{recursive:true});
 const {lockFootprints}=await import('../src/layout/text');
 await writeFile(join(ws,'base/b.kicad_pcb'),nativeBoard.replace('(property "Reference" "J1")','(property "Reference" "J1") (locked yes)'));
 const st:any={ws,spec:{base:join(ws,'base'),stem:'b',fixed:'^(J1)$',projectInputs:1},inputOverrides:{fixed:['J1']}};
 await configureFlowInputs(st,d,{fixed:[]});
 expect([...parseBoard(await readFile(join(ws,'base/b.kicad_pcb'),'utf8')).footprints.values()].filter(f=>f.locked).map(f=>f.ref)).toEqual(['R5']);
}));


test("pair spacing reports native Default provenance rather than the internal pair key", async () => fixture(async d => {
  const {lastmile: L} = await import("../src/index");
  const req = (await readProjectInputs(d)).operations;
  const specs = L.classesAndPairs(req);
  const lines = L.measureLines(L.measurePairs(parseBoard(nativeBoard), specs, ["F.Cu", "B.Cu"]), false).join("\n");
  expect(lines).toContain("net class Default width 0.2 + gap 0.2");
  expect(lines).not.toContain("pair:X_P");
  const explicit = (await readProjectInputs(d, undefined, {pairs:[{p:"X_P",n:"X_N",width:0.3}]})).operations;
  const overridden = L.measureLines(L.measurePairs(parseBoard(nativeBoard),L.classesAndPairs(explicit),["F.Cu", "B.Cu"]),false).join("\n");
  expect(overridden).toContain("width from explicit argument; gap from net class Default");
}));

test("an inner signal layer with one net's zone and no other-net tracks is a plane; one with other-net tracks is not", async () => {
  const d = await mkdtemp(join(tmpdir(), "project-inputs-planes-"));
  try {
    await writeFile(
      join(d, "b.kicad_pcb"),
      `(kicad_pcb (layers (0 "F.Cu" signal) (2 "In1.Cu" signal) (4 "In2.Cu" signal) (31 "B.Cu" signal)) (net 1 "GND") (net 2 "SIG") (net 3 "+3V3")
 (footprint "x" (layer "F.Cu") (at 0 0) (property "Reference" "U1") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "GND")) (pad "2" smd rect (at 2 0) (size 1 1) (layers "F.Cu") (net 2 "SIG")) (pad "3" smd rect (at 4 0) (size 1 1) (layers "F.Cu") (net 3 "+3V3")))
 (zone (net 1) (net_name "GND") (layer "In1.Cu"))
 (zone (net 3) (net_name "+3V3") (layer "In2.Cu"))
 (segment (start 0 0) (end 5 0) (width 0.2) (layer "In2.Cu") (net "SIG")))`,
    );
    await writeFile(join(d, "b.kicad_pro"), JSON.stringify({ net_settings: { classes: [{ name: "Default", track_width: 0.2 }] } }));
    const f = await readProjectInputs(d);
    expect(f.planeLayers).toEqual([{ layer: "In1.Cu", net: "GND", basis: "only GND zones and no other-net tracks" }]);
    expect(signalLayers(f.operations.acceptance)).toEqual(["F.Cu", "In2.Cu", "B.Cu"]);
    expect(f.operations.acceptance.stack_policy.ground_net).toBe("GND");
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});

test("planes: pair classes skip them, AGND counts as ground, a supply pour or a mixed layer is not a plane", async () => {
  const d = await mkdtemp(join(tmpdir(), "project-inputs-planes2-"));
  try {
    const pcb = (types: [string, string], zones: string) =>
      `(kicad_pcb (layers (0 "F.Cu" signal) (2 "In1.Cu" ${types[0]}) (4 "In2.Cu" ${types[1]}) (31 "B.Cu" signal)) (net 1 "AGND") (net 2 "USB_DP") (net 3 "USB_DN") (net 4 "+5V")
 (footprint "x" (layer "F.Cu") (at 0 0) (property "Reference" "U1") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "AGND")) (pad "2" smd rect (at 2 0) (size 1 1) (layers "F.Cu") (net 2 "USB_DP")) (pad "3" smd rect (at 4 0) (size 1 1) (layers "F.Cu") (net 3 "USB_DN")) (pad "4" smd rect (at 6 0) (size 1 1) (layers "F.Cu") (net 4 "+5V")))
 ${zones})`;
    await writeFile(join(d, "b.kicad_pro"), JSON.stringify({ net_settings: { classes: [{ name: "Default", track_width: 0.2, diff_pair_width: 0.2, diff_pair_gap: 0.15 }] } }));
    const zones = `(zone (net 1) (net_name "AGND") (layer "In1.Cu")) (zone (net 4) (net_name "+5V") (layer "In2.Cu"))`;
    await writeFile(join(d, "b.kicad_pcb"), pcb(["signal", "signal"], zones));
    let f = await readProjectInputs(d);
    expect(f.planeLayers.map((p) => p.layer)).toEqual(["In1.Cu"]);
    expect(f.operations.acceptance.stack_policy.ground_net).toBe("AGND");
    expect(f.operations.acceptance.net_classes.classes["pair:USB_DP"]?.layers).toEqual(["F.Cu", "In2.Cu", "B.Cu"]);
    // explicit layers: the caller's choice, planes included
    const all = await readProjectInputs(d, undefined, { layers: ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"] });
    expect(all.operations.acceptance.net_classes.classes["pair:USB_DP"]?.layers).toEqual(["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"]);
    await writeFile(join(d, "b.kicad_pcb"), pcb(["mixed", "signal"], zones));
    f = await readProjectInputs(d);
    expect(f.planeLayers).toEqual([]);
  } finally {
    await rm(d, { recursive: true, force: true });
  }
});
