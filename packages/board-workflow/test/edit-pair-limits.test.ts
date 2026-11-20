import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { checkAcceptance } from "../src/accept";
import { parseBoard } from "../src/board";
import { deriveRequirements } from "../src/onboard";
import { readProjectSettings } from "../src/project";
import { nameCopperNets } from "../src/layout/text";
import { checkEditContract, recordEditScope } from "../src/edit/contract";
import { identifyEditPairs, measureEditPair, pairAssessment } from "../src/edit/pairs";

const synthetic = `(kicad_pcb (layers (0 "F.Cu" signal) (2 "B.Cu" signal))
${[0, 20].map((x, i) => `(footprint "connector" (layer "F.Cu") (at ${x} 0) (property "Reference" "J${i}")
  (pad "1" smd circle (at 0 0) (size .2 .2) (layers "F.Cu") (net "X_P"))
  (pad "2" smd circle (at 0 .4) (size .2 .2) (layers "F.Cu") (net "X_N")))`).join("")}
(segment (start 0 0) (end 20 0) (width .2) (layer "F.Cu") (net "X_P"))
(segment (start 0 .4) (end 20 .4) (width .2) (layer "F.Cu") (net "X_N")))`;
const publicBoard = nameCopperNets(readFileSync(new URL("../../../vendor/fab_pcb/e2e/fixtures/boards/stickhub/StickHub.kicad_pcb", import.meta.url), "utf8")).text.replace(/\(net \d+\)(\s*)\(net_name "([^"\n]*)"\)/g, '(net "$2")$1(net_name "$2")').trimEnd();
const ledger: any = { plan: { id: "limits" }, impact: {}, applied: { swaps: [], adds: [], net_changes: [], before: { A1_connectivity: true } } };

for (const [label, before] of [["synthetic", synthetic], ["public StickHub", publicBoard]] as const) {
  for (const over of [false, true]) test(`${label}: growing skew ${over ? "over" : "within"} its requirement, A8 agrees`, () => {
    const req = deriveRequirements(before, readProjectSettings("{}"), { pcbName: "board.kicad_pcb" }).requirements;
    const pair = identifyEditPairs(before, req)[0]!;
    expect(pair).toBeDefined();
    const old = measureEditPair(before, pair);
    const cls: NonNullable<typeof req.acceptance.net_classes.classes[string]> = req.acceptance.net_classes.classes.TestPair = {
      pairs: [[pair.p, pair.n]], track_width: pair.w, diff_pair_width: pair.w, diff_pair_gap: pair.gap,
      layers: ["F.Cu", "B.Cu"], escape_allowance_mm: 1, inner_stray_mm: 0,
    };
    cls.intra_pair_skew_max_mm = old.skew + 1;
    cls.min_coupled_share = .6;
    cls.coupling_applies_from_mm = 5;
    const pairs = identifyEditPairs(before, req);
    const net = old.p >= old.n ? pair.p : pair.n;
    const delta = over ? 2 : .5;
    // A connected tail is deliberately counted by both current segment-sum judges.
    const s = parseBoard(before).segments.find((s) => s.net === net)!;
    const after = before.slice(0, -1) + `(segment (start ${s.b[0]} ${s.b[1]}) (end ${s.b[0] + delta} ${s.b[1]}) (width ${s.w}) (layer "${s.layer}") (net "${net}")))`;
    const result = checkEditContract(before, after, { ...ledger, scope: { ...recordEditScope(before, before, ledger, pairs), nets: [pair.p, pair.n] } });
    const detail = result.advice!.find((v) => v.kind === "pair" && v.subject === `${pair.p} / ${pair.n}`)?.detail;
    expect(detail).toContain(over ? "over limit" : "within limit");
    expect(detail).toContain("skew");
    expect(detail).toContain("→");
    expect(detail).not.toContain("via imbalance");
    if (over) {
      expect(detail).toContain('board_route {"action":"try","workspace":"EDIT_WORKSPACE"');
      expect(detail).toContain("tighten:");
    } else {
      // Default tighten still selects the pair for width/spacing/path passes.
      expect(detail).toContain("Tune:");
      expect(detail).toContain("within limit");
    }
    expect(detail).toContain('Accept: board_edit {"mode":"proof","candidate":"CANDIDATE_FOLDER","plan":{"id":"limits"');
    expect(detail).not.toContain("re-apply");
    expect(detail).toContain("allow_pair_change");
    const a8 = checkAcceptance(parseBoard(after), req, { violations: [], unconnected: 0, parity: 0 }).results.A8_pairs;
    const row = (a8.coupling as Record<string, any>)[`${pair.p} / ${pair.n}`]!;
    expect(row.length_difference_mm).toBe(measureEditPair(after, pair).a8_skew);
    if (label === "public StickHub") expect(detail).toContain("A8 skew (straight segments only)");
    expect(row.length_difference_mm > row.skew_limit_mm).toBe(over);
    const accepted = checkEditContract(before, after, { ...ledger, scope: { ...recordEditScope(before, before, ledger, pairs), nets: [pair.p, pair.n] }, plan: { id: "limits", allow_pair_change: { pairs: [[pair.p, pair.n]], reason: "accept measured tradeoff" } } });
    expect(accepted.violations.some((v) => v.kind === "pair" && v.subject === `${pair.p} / ${pair.n}`)).toBe(false);
    expect(accepted.pair_changes?.pairs[0]).toHaveProperty("assessment");
  });
}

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

test("four-pad legs retain copper sums and explain that series components are not traversed", () => {
  const before = synthetic.slice(0, -1) + [5, 10].map((x, i) =>
    `(footprint "resistor" (layer "F.Cu") (at ${x} 0) (property "Reference" "R${i}")
    (pad "1" smd circle (at 0 0) (size .2 .2) (layers "F.Cu") (net "X_P"))
    (pad "2" smd circle (at 0 .4) (size .2 .2) (layers "F.Cu") (net "X_N")))`).join("") + ")";
  const pair = identifyEditPairs(before)[0]!;
  expect(measureEditPair(before, pair).p).toBe(20);
  const result = checkEditContract(before, before, { ...ledger, scope: recordEditScope(before, before, ledger, [pair]) });
  expect(result.pair_metric_basis).toContain("Series parts / four-pad legs still use net copper sums");
});

for (const [name, text, limit] of [
  ["undeclared", synthetic, undefined],
  ["arc-only excess", synthetic, .5],
] as const) test(`${name}: in-place passes stay selectable; skew-only target remains separate`, () => {
  const pairs = identifyEditPairs(text);
  const pair = pairs[0]!;
  if (limit !== undefined) {
    pair.source = "requirements";
    pair.rule_class = "pair";
    pair.limits = { skew_max_mm: limit };
  }
  const after = text.slice(0, -1) + (limit === undefined
    ? '(segment (start 20 0) (end 22 0) (width .2) (layer "F.Cu") (net "X_P"))'
    : '(arc (start 0 0) (mid 5 5) (end 10 0) (width .2) (layer "F.Cu") (net "X_P"))') + ')';
  const result = checkEditContract(text, after, { ...ledger, scope: { ...recordEditScope(text, text, ledger, pairs), nets: [pair.p, pair.n] } });
  const detail = result.advice!.find((v) => v.kind === "pair")!.detail;
  expect(detail).toContain("Tune:");
  expect(detail).not.toContain("not a requirement pair");
  expect(detail.match(/no requirement limit/g)?.length ?? 0).toBeLessThanOrEqual(1);
  expect(detail).not.toContain("via imbalance");
  expect(detail).toContain('Accept: board_edit {"mode":"proof","candidate":"CANDIDATE_FOLDER"');
  if (limit === undefined) expect(detail.length).toBeLessThan(600);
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

for(const [label,board] of [["inferred USB",synthetic.replaceAll("X_P","USB_DP").replaceAll("X_N","USB_DN")],["public StickHub inferred pair",publicBoard]] as const) test(`${label}: worse skew offers the tuner's recorded-pair selection without a requirement class`,()=>{
 const pairs=identifyEditPairs(board), pair=pairs[0]!;
 expect(pair.source).not.toBe("requirements");
 const track=parseBoard(board).segments.find(s=>s.net===pair.p)!;
 const after=board.trimEnd().slice(0,-1)+`(segment (start ${track.b[0]} ${track.b[1]}) (end ${track.b[0]+4} ${track.b[1]}) (width ${track.w}) (layer "${track.layer}") (net "${pair.p}")))`;
 const result=checkEditContract(board,after,{...ledger,scope:{...recordEditScope(board,board,ledger,pairs),nets:[pair.p,pair.n]}});
 const finding=result.advice!.find(v=>v.kind==="pair"&&v.subject===`${pair.p} / ${pair.n}`)!;
 expect(finding.detail).toContain("skew");expect(finding.detail).toContain("Tune: board_route");
 expect(finding.detail).not.toContain("not a requirement pair");
 expect(finding.next?.tune).toStartWith("tighten:");
 expect(finding.detail).toContain("allow_pair_change");
});

test("fill keeps a measured candidate while the owner still prohibits accepting its pair change",async()=>{
 const fs=await import("node:fs/promises"),{tmpdir}=await import("node:os"),{join}=await import("node:path");
 const {createStepEngine}=await import("../src/lastmile/engine");
 const dir=await fs.mkdtemp(join(tmpdir(),"pair-fill-owner-"));
 try {
 const req=deriveRequirements(synthetic,readProjectSettings("{}"),{pcbName:"board.kicad_pcb"}).requirements;
 req.acceptance.net_classes.classes.Pair={pairs:[["X_P","X_N"]],diff_pair_width:.2,diff_pair_gap:.2,intra_pair_skew_max_mm:.1};
 (req.acceptance as any).edit_policy={forbid_choices:["allow_pair_change"]};
 const saved:any={...ledger,plan:{id:"limits",allow_pair_change:{pairs:[["X_P","X_N"]],reason:"measured tradeoff"}}};
 saved.scope={...recordEditScope(synthetic,synthetic,saved,identifyEditPairs(synthetic,req)),nets:["X_P","X_N"]};
 await fs.writeFile(join(dir,"board.kicad_pcb"),synthetic);await fs.writeFile(join(dir,"edit.json"),JSON.stringify(saved));
 const engine=createStepEngine({req,layout:{tools:{krt:null,tracemaker:null,kicadCli:null}} as any,scorer:{} as any,drc:async()=>{throw new Error("unused")},fallbackRouter:"freerouting",fill:async(_r,d)=>{await fs.writeFile(join(d,"board.kicad_pcb"),synthetic.slice(0,-1)+'(segment (start 20 0) (end 22 0) (width .2) (layer "F.Cu") (net "X_P")))');return{};}});
 const out=join(dir,".lastmile/candidate");const r=await engine.run({type:"fill",router:"freerouting"},{cur:dir,out,start:dir,pcb:"board.kicad_pcb",signal:new AbortController().signal});
 if("error" in r)throw new Error(r.error);
 expect(r.info?.pair_measurements).toHaveLength(1);
 const after=await fs.readFile(join(out,"board.kicad_pcb"),"utf8");
 expect(after).toContain('(end 22 0)');
 const proof=checkEditContract(synthetic,after,saved,undefined,req);
 expect(proof.pass).toBe(false);
 expect(proof.violations.some(v=>v.kind==="owner_policy" && v.detail.includes("allow_pair_change"))).toBe(true);
 expect(await fs.readFile(join(dir,"board.kicad_pcb"),"utf8")).toBe(synthetic);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
