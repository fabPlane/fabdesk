import { fabPcbFixture } from "./vendor-fixtures";
import { expect, test } from "bun:test";
import { checkEditContract } from "../src/edit/contract";
import { boardDigest } from "../src/edit/native-cleanup";
import { parsePlan } from "../src/edit/plan";
import {parseBoard} from "../src/board";
import {nameCopperNets} from "../src/layout/text";
import {manufacturingChanges} from "../src/edit/manufacturing";
import { readFileSync } from "node:fs";
import { onboard } from "../src/onboard";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const track = (net:string, width:number, end:number) => `(segment (start 0 0) (end ${end} 0) (width ${width}) (layer "F.Cu") (net "${net}"))`;
const board = (s:string) => `(kicad_pcb ${s})`;
const ledger = (plan:any = {}): any => ({plan:{id:"requested",...plan}, applied:{before:{A1_connectivity:false},swaps:[],adds:[],net_changes:[],symbols:0} as any, impact:{} as any, scope:{version:1 as const,nets:["USB_DP","USB_DM"],pairs:[{p:"USB_DP",n:"USB_DM",w:.4,gap:.2,neck_w:.4,reach:.75,class:"USB"}],repair_widths:{USB_DP:{width:.4,minimum:.4}}}});
// Reduced route-a74 failure: incomplete USB copper is replaced by connected, narrower copper.
test("pre-edit opens use requirements rather than historical width and pair metrics", () => {
 const before=board(track("USB_DP",.4,2)), after=board(track("USB_DP",.2,20));
 const l=ledger();
 const evidence={before:{unconnected_items:[{items:[{description:"Pad [USB_DP]"}]}]},after:{unconnected_items:[]},board_sha256:boardDigest(after)};
 const r=checkEditContract(before,after,l,evidence);
 expect(r.violations).toEqual([]);
 expect(r.routing_notes?.join(" ")).toContain("requirements");
});
// Supplier archive imported a whole setup through copper_source; copper_source alone must stay copper-only.
test("setup import needs an exact declaration and reports the measured effect", () => {
 const before=board('(setup (stackup (layer "dielectric 1" (type "core") (thickness .2) (epsilon_r 4.5))))');
 const after=before.replace(".2)",".3)");
 const l=ledger({stack:{copper_source:"supplier.kicad_pcb"}}); l.scope.nets=[]; l.scope.pairs=[]; l.scope.repair_widths={} as any; l.applied.stack={source_nets:[]};
 expect(checkEditContract(before,after,l).violations[0]?.detail).toContain("stack.board_setup");
 l.plan.stack.board_setup={sections:["stackup"],reason:"requested supplier stack"};
 const r=checkEditContract(before,after,l);
 expect(r.pass).toBe(true);
 expect((r as any).setup_changes).toBeDefined();
 expect(checkEditContract(before,after.replace('(setup','(gr_line (start 0 0) (end 1 0) (layer "Edge.Cuts")) (setup'),l).pass).toBe(false);
 expect(()=>parsePlan({id:"bad",stack:{board_setup:{sections:["everything"],reason:"x"}}})).toThrow();
});
test("proof sees the same new via manufacturing gate as adoption", () => {
 const before=board('(footprint "X" (at 0 0) (layer "F.Cu") (property "Reference" "J1") (pad "1" smd circle (at 0 0) (size 2 2) (layers "F.Cu") (net "USB_DP")))');
 const after=before.slice(0,-1)+'(via (at 0 0) (size .6) (drill .3) (layers "F.Cu" "B.Cu") (net "USB_DP") (uuid "new")))';
 const r=checkEditContract(before,after,ledger());
 expect(r.violations.some(v=>v.kind==="manufacturing" && v.detail.includes("via_in_pad") && v.detail.includes("board_edit"))).toBe(true);
});

import archive from "./fixtures/requested-edit-archive.json";
import {preEditOpenNets} from "../src/edit/open-baseline";
import {readRequirements} from "../src/onboard";
import {withDeclaredSetup} from "../src/edit/stack";
test("archived supplier setup is accepted only in declared sections; native archived USB opens are recognized",()=>{
 const before=board(`(setup ${archive.before_setup})`),after=board(`(setup ${archive.after_setup})`);
 const l=ledger({stack:{copper_source:"supplier.kicad_pcb"}});l.scope={version:1,nets:[]};l.applied.stack={source_nets:[]};
 expect(checkEditContract(before,after,l).pass).toBe(false);
 l.plan.stack.board_setup={sections:["stackup"],reason:"supplier requested stack"};
 expect(checkEditContract(before,after,l).pass).toBe(true);
 expect(preEditOpenNets("(kicad_pcb)",{unconnected_items:archive.opens})).toContain("USB_DP");
});
test("declared thickness and fabrication settings survive the item-only IPC boundary",()=>{
 const before=board('(general (thickness 1.6)) (setup (pad_to_mask_clearance 0))');
 const after=board('(general (thickness 1)) (setup (pad_to_mask_clearance .05))');
 const copied=withDeclaredSetup(before,after,{board_setup:{sections:["thickness","fabrication"],reason:"supplier"}});
 expect(copied).toContain("(thickness 1)");expect(copied).toContain("(pad_to_mask_clearance .05)");
});
test("public KiCad pic_programmer: open-net widths use requirements, frozen copper and setup sections remain protected",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"requested-public-"));
 try {
  const publicBoard=readFileSync(fabPcbFixture("pic_programmer", "pic_programmer.kicad_pcb"),"utf8");
  const named=nameCopperNets(readFileSync(fabPcbFixture("stickhub", "StickHub.kicad_pcb"),"utf8")).text;
  const land=parseBoard(named).pads.find(p=>p.layers.includes("F.Cu")&&!p.layers.includes("*.Cu"))!;
  expect(land).toBeDefined();
  const withVia=named.replace(/\)\s*$/,`(via (at ${land.x} ${land.y}) (size .6) (drill .3) (layers "F.Cu" "B.Cu") (net "${land.net}") (uuid "public-new-via")))`);
  expect(manufacturingChanges(named,withVia).some(f=>f.subject==="via_in_pad" && f.detail.includes("public-new-via"))).toBe(true);
  const publicPro=readFileSync(fabPcbFixture("pic_programmer", "pic_programmer.kicad_pro"),"utf8");
  await writeFile(join(dir,"board.kicad_pcb"),publicBoard);await writeFile(join(dir,"board.kicad_pro"),publicPro);
  await onboard(dir,{name:"public"}); const req=(await readRequirements(dir))!;
  req.acceptance.net_classes.classes.PWR_TEST={track_width:.3,nets:["USB_DP"]};
  const before=publicBoard.replace(/\)\s*$/,track("USB_DP",.4,20)+")");
  const after=before.replace(track("USB_DP",.4,20),track("USB_DP",.2,20));
  const l=ledger();l.scope.pairs=[];
  const evidence={before:{unconnected_items:[{items:[{net:"USB_DP"}]}]},after:{},board_sha256:boardDigest(after)};
  const failed=checkEditContract(before,after,l,evidence,req);
  expect(failed.violations.some(v=>v.kind==="requirements"&&v.subject==="USB_DP")).toBe(true);
  req.acceptance.net_classes.classes.USB={pairs:[["USB_DP","USB_DM"]],diff_pair_width:.3,diff_pair_gap:.2,layers:["F.Cu"],escape_layers:[],escape_allowance_mm:0,inner_stray_mm:0,intra_pair_skew_max_mm:.5,min_coupled_share:0,coupling_applies_from_mm:0};
  const skewed=after.replace(track("USB_DP",.2,20),track("USB_DP",.3,20)).replace(/\)\s*$/,track("USB_DM",.3,25)+")");
  const skew=checkEditContract(before,skewed,l,{...evidence,board_sha256:boardDigest(skewed)},req);
  expect(skew.violations.some(v=>v.kind==="requirements"&&v.detail.includes("skew"))).toBe(true);
  const badPartner=skewed.replace(track("USB_DM",.3,25),track("USB_DM",.2,20));
  expect(checkEditContract(before,badPartner,l,{...evidence,board_sha256:boardDigest(badPartner)},req).violations.some(v=>v.kind==="requirements"&&v.subject==="USB_DM")).toBe(true);
  delete req.acceptance.net_classes.classes.USB;
  const good=after.replace(track("USB_DP",.2,20),track("USB_DP",.3,20));
  expect(checkEditContract(before,good,l,{...evidence,board_sha256:boardDigest(good)},req).violations.filter(v=>v.kind==="width"||v.kind==="requirements")).toEqual([]);
  expect(checkEditContract(publicBoard,publicBoard.replace(/\)\s*$/,track("OTHER",.2,20)+")"),l).violations.some(v=>v.kind==="frozen_copper")).toBe(true);
  const withSetup=publicBoard.replace(/\)\s*$/,'(setup (stackup (layer "dielectric 1" (type "core") (epsilon_r 4)))))');
  const setupLedger=ledger({stack:{copper_source:"public-copy.kicad_pcb",board_setup:{sections:["stackup"],reason:"supplier"}}});setupLedger.scope={version:1,nets:[]};setupLedger.applied.stack={source_nets:[]};
  expect(checkEditContract(publicBoard,withSetup,setupLedger).pass).toBe(true);
 } finally {await rm(dir,{recursive:true,force:true});}
});

test("router keep record replaces open-net copper dimensions with requirement dimensions",async()=>{
 const {adaptRoutingKeep}=await import("../src/edit/routing-keep");
 const l=ledger(); l.scope.requirement_nets=["USB_DP"];
 const req:any={acceptance:{net_classes:{classes:{USB:{pairs:[["USB_DP","USB_DM"]],diff_pair_width:.2,diff_pair_gap:.15,layers:["F.Cu"]}}}}};
 const routed=adaptRoutingKeep({ledger:l,rules:{}},"native",req);
 expect(routed.perNet).toEqual([]);
 expect(routed.pairs[0]?.w).toBe(.2);
 expect(routed.req.acceptance.net_classes.classes.USB?.diff_pair_width).toBe(.2);
});
