import { expect, test } from "bun:test";
import {
  defaultStackup,
  groupCopperLayers,
  kicadCompatibility,
  stackupCrossSectionSvg,
  stackupIsometricSvg,
  visibleCopper,
} from "@fabdesk/protocol";

test("layer panel grouping hide and isolate stay usable at 160 layers", () => {
  const stackup = defaultStackup(160);
  const groups = groupCopperLayers(stackup);
  expect(groups[0]?.layers).toHaveLength(160);
  const hidden = new Set(Array.from({ length: 40 }, (_, i) => i + 10));
  expect(visibleCopper(stackup, { hidden, isolated: null, group: "all" })).toHaveLength(120);
  expect(visibleCopper(stackup, { hidden, isolated: 12, group: "signal" })).toHaveLength(1);
  const section = stackupCrossSectionSvg(stackup, { hidden: new Set(), isolated: null, group: "ground" });
  const iso = stackupIsometricSvg(stackup, { hidden: new Set(), isolated: null, group: "all" });
  expect(section).toContain("ground");
  expect(iso).toContain("F.Cu");
  expect(iso).toContain("B.Cu");
  expect(kicadCompatibility(stackup).omitted).toHaveLength(128);
});
