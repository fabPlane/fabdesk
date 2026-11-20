import { expect, test } from "bun:test";
import type { OperationInputs } from "../src/operation-input-types";
import { pairTuningSelection } from "../src/lastmile/tune-eligibility";
const req = {
  acceptance: {
    net_classes: {
      classes: {
        USB: {
          pairs: [["USB_DP", "USB_DN"]],
          diff_pair_width: 0.2,
          diff_pair_gap: 0.2,
          intra_pair_skew_max_mm: 0.5,
        },
      },
    },
  },
} as unknown as OperationInputs;
test("one selection serves default tightening and raw straight skew thresholds", () => {
  const selection = pairTuningSelection(
    req,
    "^USB_DP$",
    new Map([
      ["USB_DP", 10.500001],
      ["USB_DN", 10],
    ]),
  );
  expect(selection).toHaveLength(1);
  expect(selection[0]?.skew.canAct).toBe(true);
  const within = pairTuningSelection(
    req,
    "^USB_DN$",
    new Map([
      ["USB_DP", 10.5],
      ["USB_DN", 10],
    ]),
  );
  expect(within).toHaveLength(1);
  expect(within[0]?.skew).toEqual({ canAct: false, reason: "within its limit" });
  expect(pairTuningSelection(req, "^OTHER$")).toEqual([]);
  expect(pairTuningSelection(req, null, new Map(), [])).toEqual([]);
});
test("missing declared skew requests an explicit target", () => {
  const copy = structuredClone(req);
  delete copy.acceptance.net_classes.classes.USB!.intra_pair_skew_max_mm;
  const selection = pairTuningSelection(
    copy,
    null,
    new Map([
      ["USB_DP", 20],
      ["USB_DN", 10],
    ]),
  );
  expect(selection).toHaveLength(1);
  expect(selection[0]?.skew).toEqual({ canAct: false, reason: "no skew / length limit set in this project; give target_mm" });
});
