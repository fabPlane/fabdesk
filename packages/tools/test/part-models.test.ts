import { expect, test } from "bun:test";
import type { PartVariants } from "@fabdesk/kicad";
import { partModelNotes } from "../src/part-models";
import { displayCoverage } from "../src/tools/pcb-display";

const pcb = `(kicad_pcb
  (footprint "Module" (property "Reference" "U1"))
  (footprint "MX" (property "Reference" "SW1") (model "stock.step"))
  (footprint "Resistor" (property "Reference" "R1") (model "stock.step"))
  (footprint "MountingHole:3mm" (property "Reference" "H1"))
  (footprint "Optional" (property "Reference" "D1") (attr dnp)))`;
const variant = {
  path: "private-local-file",
  declared: "",
  placement: [0, 0, 0, 0] as const,
  provider: "Vendor",
  url: "https://example.org/part.step",
};
const parts: PartVariants = new Map([
  [0, { ...variant, ref: "U1", kind: "Manufacturer" }],
  [
    1,
    {
      ...variant,
      ref: "SW1",
      declared: "stock.step",
      kind: "Family",
      url: "https://example.org/family.step",
    },
  ],
]);
const mesh = (name: string) => ({
  name,
  vertices: 3,
  origin: { x: 0, y: 0, z: 0 },
  bounds: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
});

test("count only exported bodies and keep family examples out of exact coverage", () => {
  const roots = ["U1", "SW1", "R1"].map(mesh);
  const { warnings, loaded } = partModelNotes(parts, roots, pcb);
  expect([...loaded]).toEqual(["U1", "SW1"]);
  expect(warnings).toContain("Preview bodies | 3 | 3 | 1");
  expect(warnings).toContain(
    "Preview STEP | Manufacturer | Vendor | https://example.org/part.step | U1",
  );
  expect(warnings.join(" ")).not.toContain(variant.path);
  expect(displayCoverage(pcb, roots, parts)).toMatchObject({ loaded: 2, missing: ["SW1"] });
});
test("an empty mesh never earns source credit or suppresses the fallback", () => {
  const roots = [mesh("U1"), { ...mesh("SW1"), vertices: 0, bounds: null }];
  const { warnings, loaded } = partModelNotes(parts, roots, pcb);
  expect([...loaded]).toEqual(["U1"]);
  expect(warnings).toContain("Could not add 3D model for SW1.");
  expect(warnings).toContain("Preview bodies | 1 | 3 | 0");
  expect(warnings.join(" ")).not.toContain("Family");
  expect(partModelNotes(undefined, roots, pcb).warnings).toEqual([]);
});

test("a specification match counts as visible only, never as verified enclosure CAD", () => {
  const models: PartVariants = new Map([[0, { ...variant, ref: "U1", kind: "Candidate" }]]);
  const roots = ["U1", "SW1", "R1"].map(mesh);
  expect(partModelNotes(models, roots, pcb).warnings).toContain("Preview bodies | 3 | 3 | 2");
  expect(displayCoverage(pcb, roots, models).missing).toContain("U1");
});
