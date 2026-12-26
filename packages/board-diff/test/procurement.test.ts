import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compareBoardPair, compareRevisions, componentRole } from "../src";

const pcb = readFileSync(new URL("./fixtures/procurement.kicad_pcb", import.meta.url), "utf8");
const comparePcb = (next: string) => compareRevisions({ kicadPcb: pcb }, { kicadPcb: next });
const sch = (fields: string) => `(kicad_sch (version 20250114) (generator "eeschema")
  (symbol (lib_id "Device:R") (at 50 50 0) (unit 1)
    ${fields}
    (property "Reference" "R1" (at 52 48 0))
    (property "Value" "10k" (at 52 50 0))))`;

test("a different MPN alone changes a part with the same value, footprint and pads", () => {
  const { diff, text, from, to } = comparePcb(pcb.replace("0710KL", "0710Kl"));
  expect(diff.components.changed[0]).toMatchObject({
    ref: "R1", reasons: ["mpn"],
    before: { manufacturer: "Yageo", mpn: "RC0805FR-0710KL", sku: "C17414" },
    after: { mpn: "RC0805FR-0710Kl" },
  });
  expect(text).toContain("R1 (mpn)");
  expect(componentRole("R1", diff, "pcb")).toBe("changed");
  expect(compareBoardPair(from, to).changes[0]?.reasons).toEqual(["mpn"]);
});

test("aliases ignore case and separators while manufacturer and SKU stay independent", () => {
  const next = pcb.replace('"MPN"', '"Manufacturer_Part Number"')
    .replace('"Manufacturer"', '"mFr"').replace("LCSC Part #", "Vendor SKU");
  expect(comparePcb(next).diff.components.unchanged).toEqual(["R1"]);
  expect(comparePcb(next.replace("C17414", "C17415")).diff.components.changed[0]?.reasons).toEqual(["sku"]);
  expect(comparePcb(next.replace("Yageo", "Other")).diff.components.changed[0]?.reasons).toEqual(["manufacturer"]);
});

test("PCB attribute presence is distinct from omission and unrelated position flags", () => {
  const { diff } = comparePcb(pcb.replace("(attr smd)", "(attr smd dnp exclude_from_bom)"));
  const change = diff.components.changed[0]!;
  expect(change.reasons).toEqual(["dnp", "exclude-from-bom"]);
  expect(change.before.dnp).toBeUndefined();
  expect(change.before.excludeFromBom).toBeUndefined();
  expect(change.after).toMatchObject({ dnp: true, excludeFromBom: true });
  expect(comparePcb(pcb.replace("(attr smd)", "(attr smd exclude_from_pos_files)")).diff.components.changed).toEqual([]);
});

test("schematic dnp and inverted in_bom retain explicit false through PCB overlay", () => {
  const revision = (fields: string) => ({ kicadPcb: pcb, kicadSch: sch(fields) });
  const fitted = revision("(dnp no) (in_bom yes)");
  const { diff } = compareRevisions(fitted, revision("(dnp yes) (in_bom no)"));
  expect(diff.components.changed[0]).toMatchObject({
    reasons: ["dnp", "exclude-from-bom"],
    before: { dnp: false, excludeFromBom: false },
    after: { dnp: true, excludeFromBom: true },
  });
  expect(componentRole("R1", diff, "schematic")).toBe("changed");
  expect(compareRevisions(revision(""), fitted).diff.components.changed[0]?.reasons).toEqual(["dnp", "exclude-from-bom"]);
});

test("missing or unrecognized fields stay unknown and schematic-only fields survive", () => {
  const before = { kicadSch: sch("") };
  const unknown = sch('(property "MPN" "  ") (property "DNP" "maybe") (property "Supplier" "ABC") (on_board no)');
  expect(compareRevisions(before, { kicadSch: unknown }).diff.components.unchanged).toEqual(["R1"]);
  const fields = '(property "Mfr Part #" "001") (property "supplier_sku" "002") (property "MFG" "ABC")';
  const { diff } = compareRevisions(before, { kicadSch: sch(fields) });
  expect(diff.components.changed[0]).toMatchObject({
    reasons: ["manufacturer", "mpn", "sku"], after: { manufacturer: "ABC", mpn: "001", sku: "002" },
  });
});

test("native identity still matches a rename with a simultaneous SKU change", () => {
  const { from, to } = comparePcb(pcb.replace('"R1"', '"R2"').replace("C17414", "C17415"));
  expect(compareBoardPair(from, to).changes).toMatchObject([
    { kind: "renamed", fromRef: "R1", toRef: "R2", reasons: ["reference", "sku"] },
  ]);
});

test("explicit custom flags survive merging and native flags override them", () => {
  const fields = '(property "Do Not Populate" "false") (property "Exclude_from_BOM" "0")';
  const before = { kicadSch: sch(fields) };
  const after = { kicadSch: sch(`(dnp yes) (in_bom no) ${fields}`) };
  expect(compareRevisions(before, after).diff.components.changed[0]).toMatchObject({
    before: { dnp: false, excludeFromBom: false },
    after: { dnp: true, excludeFromBom: true },
  });
  const kicadPcb = pcb.replace("(attr smd)", `${fields} (attr smd)`);
  const { diff } = compareRevisions({ ...before, kicadPcb }, { ...after, kicadPcb });
  expect(diff.components.changed[0]).toMatchObject({
    reasons: ["dnp", "exclude-from-bom"],
    after: { procurementBySource: {
      pcb: { dnp: false, excludeFromBom: false },
      schematic: { dnp: true, excludeFromBom: true },
    } },
  });
});

const oldMpn = "RC0805FR-0710KL";
const both = {
  kicadPcb: pcb.replace("(attr smd)", '(property "DNP" "no") (property "Exclude from BOM" "no") (attr smd)'),
  kicadSch: sch(`(property "MPN" "${oldMpn}") (dnp no) (in_bom yes)`),
};

for (const source of ["kicadSch", "kicadPcb"] as const) {
  test(`${source} MPN changes independently of the stale peer`, () => {
    const next = { ...both, [source]: both[source].replace(oldMpn, "NEW") };
    const { diff } = compareRevisions(both, next);
    expect(diff.components.changed[0]).toMatchObject({
      reasons: ["mpn"],
      after: { procurementBySource: {
        pcb: { mpn: source === "kicadPcb" ? "NEW" : oldMpn },
        schematic: { mpn: source === "kicadSch" ? "NEW" : oldMpn },
      } },
    });
    expect(compareRevisions(next, next).diff.components.unchanged).toEqual(["R1"]);
  });

  test(`${source} DNP and BOM exclusion change independently of the stale peer`, () => {
    const dnp = source === "kicadSch" ? "(dnp no)" : '(property "DNP" "no")';
    const bom = source === "kicadSch" ? "(in_bom yes)" : '(property "Exclude from BOM" "no")';
    const reasons = (text: string) =>
      compareRevisions(both, { ...both, [source]: text }).diff.components.changed[0]?.reasons;
    expect(reasons(both[source].replace(dnp, dnp.replace("no", "yes")))).toEqual(["dnp"]);
    expect(reasons(both[source].replace(bom, source === "kicadSch" ? "(in_bom no)" : bom.replace("no", "yes"))))
      .toEqual(["exclude-from-bom"]);
    expect(reasons(both[source].replace(dnp, ""))).toEqual(["dnp"]);
    expect(reasons(both[source].replace(bom, ""))).toEqual(["exclude-from-bom"]);
  });
}

test("synchronized updates produce one reason per field", () => {
  const next = {
    kicadPcb: pcb.replace(oldMpn, "NEW").replace("(attr smd)", "(attr smd dnp exclude_from_bom)"),
    kicadSch: sch('(property "MPN" "NEW") (dnp yes) (in_bom no)'),
  };
  expect(compareRevisions(both, next).diff.components.changed[0]?.reasons).toEqual(["mpn", "dnp", "exclude-from-bom"]);
});
