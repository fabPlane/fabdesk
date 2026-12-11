import { fabPcbFixture } from "./vendor-fixtures";
import { expect, test } from "bun:test";

import { boardDigest } from "../src/edit/native-cleanup";
import { parsePlan } from "../src/edit/plan";
import {parseBoard} from "../src/board";
import {nameCopperNets} from "../src/layout/text";
import { readFileSync } from "node:fs";




import { onboard } from "./native-fixture";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const track = (net:string, width:number, end:number) => `(segment (start 0 0) (end ${end} 0) (width ${width}) (layer "F.Cu") (net "${net}"))`;
const board = (s:string) => `(kicad_pcb ${s})`;
const ledger = (plan:any = {}): any => ({plan:{id:"requested",...plan}, applied:{before:{A1_connectivity:false},swaps:[],adds:[],net_changes:[],symbols:0} as any, impact:{} as any, scope:{version:1 as const,nets:["USB_DP","USB_DM"],pairs:[{p:"USB_DP",n:"USB_DM",w:.4,gap:.2,neck_w:.4,reach:.75,class:"USB"}],repair_widths:{USB_DP:{width:.4,minimum:.4}}}});

import archive from "./fixtures/requested-edit-archive.json";
import {preEditOpenNets} from "../src/edit/open-baseline";




import { readRequirements } from "./native-fixture";
import {withDeclaredSetup} from "../src/edit/stack";
test("declared thickness and fabrication settings survive the item-only IPC boundary",()=>{
 const before=board('(general (thickness 1.6)) (setup (pad_to_mask_clearance 0))');
 const after=board('(general (thickness 1)) (setup (pad_to_mask_clearance .05))');
 const copied=withDeclaredSetup(before,after,{board_setup:{sections:["thickness","fabrication"],reason:"supplier"}});
 expect(copied).toContain("(thickness 1)");expect(copied).toContain("(pad_to_mask_clearance .05)");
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
