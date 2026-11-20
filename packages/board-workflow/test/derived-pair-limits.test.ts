import { releaseFab, ReleaseStop } from "../src/release/fab";
import { REQUIREMENT_FILES } from "../src/requirements";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setLatest } from "../src/review/store";
import { basename, join } from "node:path";
import { openReviewProject, runReview, reviewGate } from "../src/index";
import { fakeEnv } from "./review-fixture";
import { writeJsonFile } from "../src/files";
import * as pairIdentity from "../src/edit/pairs";
import renamedBaseline from "./fixtures/pair-renamed-baseline.json";
import { boardPlan, BUILTIN_PLANS, type KrtPlan } from "../src/layout/plan";
import { checkEditContract, recordEditScope } from "../src/edit/contract";
import ownerClasses from "./fixtures/pair-owner-classes.json";
import { resolvePairLimits } from "../src/pair-limits";
import { figuresOf, boardNets } from "../src/lastmile/gate";
import { expect, test, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { deriveRequirements } from "../src/onboard";
import { readProjectSettings } from "../src/project";
import { nameCopperNets } from "../src/layout/text";
import { identifyEditPairs, pairAssessment, pairRoutingOverlay, type EditPair } from "../src/edit/pairs";
import { pairTuningSelection } from "../src/lastmile/tune-eligibility";
import { checkAcceptance } from "../src/accept";
import { parseBoard } from "../src/board";
import proof from "./fixtures/ffc-pair-proof.json";

const board = nameCopperNets(
  readFileSync(
    new URL(
      "../../../vendor/fab_pcb/e2e/fixtures/boards/stickhub/StickHub.kicad_pcb",
      import.meta.url,
    ),
    "utf8",
  ),
).text.replace(/\(net \d+\)(\s*)\(net_name "([^"\n]*)"\)/g, '(net "$2")$1(net_name "$2")');
const derive = () =>
  deriveRequirements(board, readProjectSettings("{}"), { pcbName: "StickHub.kicad_pcb" });
test("public StickHub records guidance without adding pair identity", () => {
  const d = derive();
  expect(d.counts.pairs).toBe(0);
  expect(Object.values(d.requirements.acceptance.net_classes.classes).some(c => c.pairs?.length)).toBe(false);
  expect(Object.keys(d.requirements.acceptance.pair_guidance ?? {}).length).toBeGreaterThan(0);
  expect(d.review.join("\n")).toContain("pair limits derived for");
});
test("archived FFC assessment resolves limits even for old receipts", () => {
  const pair = proof.pairs[0]! as EditPair,
    change = proof.changes[0]!;
  const summary = pairAssessment(pair, change.before, change.after);
  expect(summary).toContain("max 1.27 mm");
  expect(summary).toContain("TI SPRAAR7J");
  expect(summary).toContain("advisory");
  expect(summary).toContain("over limit");
  expect(summary).not.toContain("no requirement limit");
});
test("old requirements resolve at read time without mutation; tuning and A8 agree", () => {
  const req = derive().requirements;
  req.acceptance.net_classes.classes = {};
  const before = JSON.stringify(req);
  const pairs = identifyEditPairs(board, req);
  const pair = pairs[0]!;
  expect(pair.limits?.skew_max_mm).toBeGreaterThan(0);
  const tuning = pairTuningSelection(
    req,
    null,
    new Map([
      [pair.p, 100],
      [pair.n, 0],
    ]),
    [pair],
  );
  expect(tuning[0]?.skew.canAct).toBe(true);
  expect(tuning[0]?.limits.coupled_share_min).toBe(.5);
  expect(tuning[0]?.limits.coupling_applies_from_mm).toBe(7);
  const a8 = checkAcceptance(parseBoard(board), req, { violations: [], unconnected: 0, parity: 0 })
    .results.A8_pairs;
  expect(a8.pass).toBe(true);
  expect(Object.keys(a8.coupling as object).length).toBeGreaterThan(0);
  expect(JSON.stringify(req)).toBe(before);
});

test("derived A8 measurements do not enter lastmile gate figures", () => {
  const req = derive().requirements;
  const acc = checkAcceptance(parseBoard(board), req, {
    violations: [],
    unconnected: 0,
    parity: 0,
  });
  const f = figuresOf(acc, [], boardNets(req));
  expect(f.pairs).toEqual({});
  expect(f.pairs_todo).toBe(0);
});

test("existing native-derived owner classes remain byte-for-byte unchanged", () => {
  const settings = readProjectSettings(
    JSON.stringify({
      net_settings: {
        classes: [{ name: "Default" }, { name: "USB", diff_pair_width: 0.22, diff_pair_gap: 0.18 }],
        netclass_patterns: [{ pattern: "*", netclass: "USB" }],
      },
    }),
  );
  const classes = deriveRequirements(board, settings, { pcbName: "board.kicad_pcb" }).requirements
    .acceptance.net_classes.classes;
  expect(JSON.stringify(classes)).toBe(JSON.stringify(ownerClasses));
});

test("owner targets win and unsourced interfaces use the Fabdesk default", () => {
  const owner = {
    intra_pair_skew_max_mm: 0.8,
    min_coupled_share: 0.9,
    coupling_applies_from_mm: 12,
  };
  const resolved = resolvePairLimits("USB_DP", "USB_DN", owner);
  expect(resolved.limits).toEqual({
    skew_max_mm: 0.8,
    coupled_share_min: 0.9,
    coupling_applies_from_mm: 12,
  });
  expect(resolved.owner).toEqual({ skew: true, coupling: true });
  expect(resolvePairLimits("LVDS_P", "LVDS_N").limits.skew_max_mm).toBe(2.5);
  expect(resolvePairLimits("USB_SSTXP", "USB_SSTXN").limits.skew_max_mm).toBe(0.127);
});

for (const [p,n,limit] of [
  ["/USB Interface/RS485_TX_P","/USB Interface/RS485_TX_N",2.5],
  ["/usb_bridge/UART_RX_P","/usb_bridge/UART_RX_N",2.5],
  ["/USB/LVDS_TX0_P","/USB/LVDS_TX0_N",2.5],
  ["USB_Class/ADC_IN_P","USB_Class/ADC_IN_N",2.5],
  ["/USB_Bypass/D_P","/USB_Bypass/D_N",1.27],
  ["USB_D_P","USB_D_N",1.27],
  ["/user_interface/USB_D_P","/user_interface/USB_D_N",1.27],
  ["/CM5/USB3-1-D_P","/CM5/USB3-1-D_N",1.27],
  ["/USB/D+","/USB/D-",1.27],
  ["/D+","/D-",2.5],
  ["DP","DM",2.5],
  ["DP_TX0_P","DP_TX0_N",2.5],
  ["/USB3/TX_P","/USB3/TX_N",.127],
  ["/SS/RX0_P","/SS/RX0_N",.127],
] as const) test(`recognition ${p}`,()=>expect(resolvePairLimits(p,n).limits.skew_max_mm).toBe(limit));

test("advisory over-skew pairs are reported separately from reroute plans",()=>{
 const req=derive().requirements;
 const pair=identifyEditPairs(board,req)[0]!;
 const s=parseBoard(board).segments.find(s=>s.net===pair.p)!;
 const after=board.trimEnd().slice(0,-1)+`(segment (start ${s.b[0]} ${s.b[1]}) (end ${s.b[0]+100} ${s.b[1]}) (width ${s.w}) (layer "${s.layer}") (net "${pair.p}")))`;
 const a8=checkAcceptance(parseBoard(after),req,{violations:[],unconnected:0,parity:0}).results.A8_pairs;
 expect(a8.pairs_to_reroute).toEqual([]);
 expect(a8.advisory_over_skew).toContainEqual([pair.p,pair.n]);
 expect(a8.pass).toBe(true);
});

test("per-field fallback basis follows the field actually supplied",()=>{
 const r=resolvePairLimits("USB_DP","USB_DN",undefined,{limits:{coupled_share_min:.8},fieldBasis:{skew:"unused",coupling:"recorded coupling",from:"unused"}});
 expect(r.fieldBasis.skew).toContain("TI SPRAAR7J");
 expect(r.fieldBasis.coupling).toBe("recorded coupling");
 expect(r.fieldBasis.from).toContain("Fabdesk default");
 const owner=resolvePairLimits("USB_DP","USB_DN",{intra_pair_skew_max_mm:.6},{limits:{skew_max_mm:.7,coupled_share_min:.8},fieldBasis:{skew:"recorded",coupling:"recorded coupling",from:"unused"}});
 expect(owner.limits.skew_max_mm).toBe(.6);
 expect(owner.fieldBasis.skew).toBe("owner requirements");
 expect(owner.limits.coupled_share_min).toBe(.8);
});

test("public renamed power nets preserve baseline classes, rank and edit pair identity",()=>{
 let renamed=board;
 const names=[["VBAT_P","VBAT_N"],["MOTOR_P","MOTOR_N"],["LED+","LED-"],["Net-(U999-V+)","Net-(U999-V-)"]];
 identifyEditPairs(board).slice(0,4).forEach((p,i)=>{
  renamed=renamed.replaceAll(JSON.stringify(p.p),JSON.stringify(names[i]![0])).replaceAll(JSON.stringify(p.n),JSON.stringify(names[i]![1]));
 });
 const settings=readProjectSettings(JSON.stringify({net_settings:{classes:[{name:"Default",diff_pair_width:5,diff_pair_gap:5},{name:"Power",track_width:1}],netclass_patterns:[{pattern:"VBAT_*",netclass:"Power"},{pattern:"MOTOR_*",netclass:"Power"}]}}));
 const req=deriveRequirements(renamed,settings,{pcbName:"StickHub.kicad_pcb"}).requirements;
 expect(req.acceptance.net_classes.classes).toEqual(renamedBaseline.classes);
 expect(boardPlan(BUILTIN_PLANS.rank as KrtPlan,req.acceptance)).toEqual(renamedBaseline.rank);
 const pairs=identifyEditPairs(renamed,req);
 for(const [p,n] of names) {
  expect(pairs.some(t=>t.p===p||t.n===p)).toBe(false);
  expect(JSON.stringify(req.acceptance.pair_guidance)).not.toContain(p!);
  const after=renamed.trimEnd().slice(0,-1)+`(segment (start 0 0) (end 3 0) (width .2) (layer "F.Cu") (net "${p}")))`;
  const ledger:any={plan:{id:"power"},impact:{},applied:{swaps:[],adds:[],net_changes:[],before:{A1_connectivity:true}}};
  ledger.scope={...recordEditScope(renamed,renamed,ledger,pairs),nets:[p,n]};
  expect(checkEditContract(renamed,after,ledger).violations.some(v=>v.kind==="pair"&&v.subject.includes(p!))).toBe(false);
 }
});

test("owner-free tune keeps the captured .25 mm gap and width",()=>{
 const req=derive().requirements;
 const pair={...proof.pairs[0]!,gap:.25} as EditPair;
 const overlay=pairRoutingOverlay(req,[pair]);
 const selected=pairTuningSelection(overlay)[0]!.pair;
 expect(selected.gap).toBe(.25);
 expect(selected.w).toBe(pair.w);
 expect(pairTuningSelection(req)).toEqual([]);
});

test("recorded guidance overrides interface advice but cannot declare a pair",()=>{
 const req=derive().requirements;
 const pair=identifyEditPairs(board,req)[0]!;
 req.acceptance.pair_guidance!['["VBAT_P","VBAT_N"]']={limits:{skew_max_mm:.01},fieldBasis:{skew:"advice",coupling:"advice",from:"advice"}};
 req.acceptance.pair_guidance![JSON.stringify([pair.p,pair.n])]={limits:{skew_max_mm:.42},fieldBasis:{skew:"recorded board guidance",coupling:"unused",from:"unused"}};
 const identified=identifyEditPairs(board,req);
 expect(identified.some(p=>p.p==="VBAT_P")).toBe(false);
 const updated=identified.find(p=>p.p===pair.p)!;
 expect(updated.limits?.skew_max_mm).toBe(.42);
 expect(updated.limits_field_basis?.skew).toBe("recorded board guidance");
 expect(pairTuningSelection(req,null,new Map([[pair.p,20],[pair.n,10]]),[updated])[0]!.limits.skew_max_mm).toBe(.42);
});

test("onboard review groups limits by basis rather than listing every net",()=>{
 const d=derive();
 const line=d.review.find(r=>r.startsWith("pair limits derived for"))!;
 const basisCount=new Set(Object.values(d.requirements.acceptance.pair_guidance!).map(g=>JSON.stringify(g.fieldBasis))).size;
 expect((line.match(/pairs \(/g)??[]).length).toBe(basisCount);
 expect(line.length).toBeLessThan(1200);
});

for (const [p, n, limit] of [
  ["/USB3_HUB/I2S_TX_P", "/USB3_HUB/I2S_TX_N", 2.5],
  ["/USB3/SATA_TX_P", "/USB3/SATA_TX_N", 2.5],
  ["/SS_Sensor/UART_TX_P", "/SS_Sensor/UART_TX_N", 2.5],
  ["/USB3/LVDS_RX_P", "/USB3/LVDS_RX_N", 2.5],
  ["/USB3/RS485_TX_P", "/USB3/RS485_TX_N", 2.5],
  ["USBDP", "USBDM", 1.27],
  ["USBC_DP", "USBC_DN", 1.27],
  ["USB_DP1", "USB_DN1", 1.27],
  ["Net-(J1-D+)", "Net-(J1-D-)", 2.5],
  ["Net-(U21-USB2DN_DP3)", "Net-(U21-USB2DN_DM3)", 1.27],
  ["USBC2_RX1_P", "USBC2_RX1_N", .127],
  ["SS_RX0_P", "SS_RX0_N", .127],
  ["SSTXP", "SSTXN", .127],
  ["/CM5/USB3-0-RX_P", "/CM5/USB3-0-RX_N", .127],
] as const) test(`round 3 recognition ${p}`, () => {
  expect(resolvePairLimits(p, n).limits.skew_max_mm).toBe(limit);
});

function overSkewBoard() {
  const req = derive().requirements;
  const pair = identifyEditPairs(board, req)[0]!;
  const seg = parseBoard(board).segments.find(s => s.net === pair.p)!;
  const text = board.trimEnd().slice(0, -1) + `(segment (start ${seg.b[0]} ${seg.b[1]}) (end ${seg.b[0] + 100} ${seg.b[1]}) (width ${seg.w}) (layer "${seg.layer}") (net "${pair.p}")))`;
  return { req, pair, text };
}

test("A8 counts owner limits separately from advisory skew and coupling", () => {
  const {req, pair, text} = overSkewBoard();
  const check = () => checkAcceptance(parseBoard(text), req, {violations: [], unconnected: 0, parity: 0}).results.A8_pairs;
  const advice = check();
  expect(advice.advisory_over_skew).toContainEqual([pair.p, pair.n]);
  expect(advice.pairs_over_skew_limit).toBe(0);
  expect(advice.pairs_uncoupled).toBe(0);
  req.acceptance.net_classes.classes["Owner"] = {
    track_width: pair.w, inner_stray_mm: 0, neck_min_width_ratio: 0, neck_max_mm: 10000,
    pairs: [[pair.p, pair.n]], diff_pair_width: pair.w, diff_pair_gap: pair.gap,
    layers: parseBoard(text).copperLayers, escape_allowance_mm: 1000,
    intra_pair_skew_max_mm: 1, min_coupled_share: 1, coupling_applies_from_mm: 0,
  };
  expect(check().pairs_over_skew_limit).toBe(1);
  expect(check().pairs_uncoupled).toBe(1);
});

for (const owner of [false, true]) test(`over-skew review gate: owner=${owner}`, async () => {
  const {req, pair, text} = overSkewBoard();
  // Isolate review's skew question from unrelated acceptance findings on this public board.
  if (owner) req.acceptance.net_classes.classes["Owner"] = {
    track_width: pair.w, inner_stray_mm: 0, neck_min_width_ratio: 0, neck_max_mm: 10000,
    pairs: [[pair.p, pair.n]], diff_pair_width: pair.w, diff_pair_gap: pair.gap,
    layers: parseBoard(text).copperLayers, escape_allowance_mm: 1000, intra_pair_skew_max_mm: 1,
  };
  const dir = await mkdtemp(join(tmpdir(), "pair-review-r3-"));
  try {
    await writeFile(join(dir, "board.kicad_pcb"), text);
    await writeFile(join(dir, "board.kicad_sch"), "(kicad_sch)");
    for (const kind of ["acceptance", "circuit", "mechanical", "heights"] as const)
      await writeJsonFile(join(dir, ".fabdesk", "board", "requirements", REQUIREMENT_FILES[kind]), req[kind]);
    const project = await openReviewProject(dir);
    const result = await runReview(project, fakeEnv(), {offline: true, checks: ["drc", "acceptance"]});
    const skew = result.review.findings.filter(f => f.rule === "SKEW" && f.net === pair.p);
    expect(skew).toHaveLength(1);
    expect(skew[0]!.severity).toBe(owner ? "question" : "note");
    if (!owner) {
      expect(skew[0]!.claim).toContain("advisory");
      expect(skew[0]!.claim).toContain(String(resolvePairLimits(pair.p, pair.n).limits.skew_max_mm));
      expect(skew[0]!.claim).toContain(resolvePairLimits(pair.p, pair.n).fieldBasis.skew);
    }
    // Publish a review fixture containing only this check's skew findings, so unrelated
    // acceptance issues on StickHub cannot mask the release disposition gate.
    await writeJsonFile(join(result.dir, "review.json"), {...result.review, findings: skew});
    await setLatest(dir, basename(result.dir));
    const gate = await reviewGate(project);
    expect(result.evaluation.open.some(f => f.rule === "SKEW" && f.net === pair.p)).toBe(owner);
    expect(gate.state).toBe(owner ? "open" : "pass");
    expect(gate.exit).toBe(owner ? 2 : 0);
    const reachedAcceptance = new Error("reached acceptance after the review gate");
    const stopped = await releaseFab({
      project: dir, stem: "board", pcb: project.pcb, schematic: null,
      out: join(dir, "release"), cli: {path: "must-not-export", version: ""},
      gates: {
        review: async () => gate,
        acceptance: async () => { throw reachedAcceptance; },
      },
    }).catch((error: unknown) => error);
    if (owner) {
      expect(stopped).toBeInstanceOf(ReleaseStop);
      expect((stopped as ReleaseStop).gate).toBe("review");
    } else expect(stopped).toBe(reachedAcceptance);
  } finally { await rm(dir, {recursive: true, force: true}); }
});

test("A8 skips edit identification when there are no name pairs outside owner classes", () => {
  const parsed = parseBoard(board);
  const req = derive().requirements;
  req.acceptance.net_classes.classes = {};
  for (const s of parsed.segments) s.net = "SIGNAL";
  for (const p of parsed.pads) p.net = "SIGNAL";
  const spy = spyOn(pairIdentity, "identifyBoardPairs");
  try {
    checkAcceptance(parsed, req, {violations: [], unconnected: 0, parity: 0});
    expect(spy).not.toHaveBeenCalled();
  } finally { spy.mockRestore(); }
});
