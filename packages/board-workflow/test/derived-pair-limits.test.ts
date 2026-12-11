import { releaseFab, ReleaseStop } from "../src/release/fab";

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
import { recordEditScope } from "../src/edit/measurements";
import ownerClasses from "./fixtures/pair-owner-classes.json";
import { resolvePairLimits } from "../src/pair-limits";
import { figuresOf, boardNets } from "../src/lastmile/gate";
import { expect, test, spyOn } from "bun:test";
import { readFileSync } from "node:fs";

import { readProjectSettings } from "../src/project";
import { nameCopperNets } from "../src/layout/text";
import { identifyEditPairs, pairAssessment, pairRoutingOverlay, type EditPair } from "../src/edit/pairs";
import { pairTuningSelection } from "../src/lastmile/tune-eligibility";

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
test("archived FFC assessment resolves limits even for old receipts", () => {
  const pair = proof.pairs[0]! as EditPair,
    change = proof.changes[0]!;
  const summary = pairAssessment(pair, change.before, change.after);
  expect(summary).not.toContain("max ");
  expect(summary).not.toContain("TI SPRAAR7J");
  expect(summary).toContain("skew");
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
  expect(resolvePairLimits("LVDS_P", "LVDS_N").limits.skew_max_mm).toBeUndefined();
  expect(resolvePairLimits("USB_SSTXP", "USB_SSTXN").limits.skew_max_mm).toBeUndefined();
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
] as const) test(`recognition ${p}`,()=>expect(resolvePairLimits(p,n).limits.skew_max_mm).toBeUndefined());

test("per-field fallback basis follows the field actually supplied",()=>{
 const r=resolvePairLimits("USB_DP","USB_DN",undefined,{limits:{coupled_share_min:.8},fieldBasis:{skew:"unused",coupling:"recorded coupling",from:"unused"}});
 expect(r.fieldBasis.skew).toBe("no limit set");
 expect(r.limits.coupled_share_min).toBeUndefined();
 expect(r.limits.coupling_applies_from_mm).toBeUndefined();
 const owner=resolvePairLimits("USB_DP","USB_DN",{intra_pair_skew_max_mm:.6},{limits:{skew_max_mm:.7,coupled_share_min:.8},fieldBasis:{skew:"recorded",coupling:"recorded coupling",from:"unused"}});
 expect(owner.limits.skew_max_mm).toBe(.6);
 expect(owner.fieldBasis.skew).toBe("owner requirements");
 expect(owner.limits.coupled_share_min).toBeUndefined();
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
  expect(resolvePairLimits(p, n).limits.skew_max_mm).toBeUndefined();
});
