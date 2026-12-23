import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureDesignRevision,
  captureDesignRevisionFromDirectory,
  compareSchematicPcbParity,
  diffDesignRevisions,
  diffNativeObjects,
} from "../src";

const SCH_TWO_VMID = `(kicad_sch (version 20231120)
  (symbol (lib_id "Device:R") (at 10 20 0) (unit 1)
    (uuid "11111111-1111-1111-1111-111111111111")
    (property "Reference" "R1" (at 10 18 0))
    (property "Value" "10k" (at 10 22 0))
    (property "Footprint" "Resistor_SMD:R_0603_1608Metric" (at 10 24 0))
    (pin "1" (uuid "p1"))
    (pin "2" (uuid "p2"))
  )
  (symbol (lib_id "Device:R") (at 30 20 0) (unit 1)
    (uuid "22222222-2222-2222-2222-222222222222")
    (property "Reference" "R2" (at 30 18 0))
    (property "Value" "4.7k" (at 30 22 0))
    (property "Footprint" "Resistor_SMD:R_0603_1608Metric" (at 30 24 0))
    (pin "1" (uuid "p3"))
    (pin "2" (uuid "p4"))
  )
  (label "VMID" (at 15 20 0) (uuid "aaaa0001-0000-0000-0000-000000000001"))
  (label "VMID" (at 25 20 0) (uuid "aaaa0002-0000-0000-0000-000000000002"))
  (wire (pts (xy 10 20) (xy 15 20)) (uuid "bbbb0001-0000-0000-0000-000000000001"))
)`;

const SCH_FOUR_VMID = `(kicad_sch (version 20231120)
  (symbol (lib_id "Device:R") (at 10 20 0) (unit 1)
    (uuid "11111111-1111-1111-1111-111111111111")
    (property "Reference" "R1" (at 10 18 0))
    (property "Value" "10k" (at 10 22 0))
    (property "Footprint" "Resistor_SMD:R_0603_1608Metric" (at 10 24 0))
    (pin "1" (uuid "p1"))
    (pin "2" (uuid "p2"))
  )
  (symbol (lib_id "Device:R") (at 30 20 0) (unit 1)
    (uuid "22222222-2222-2222-2222-222222222222")
    (property "Reference" "R2" (at 30 18 0))
    (property "Value" "4.7k" (at 30 22 0))
    (property "Footprint" "Resistor_SMD:R_0603_1608Metric" (at 30 24 0))
    (pin "1" (uuid "p3"))
    (pin "2" (uuid "p4"))
  )
  (label "VMID" (at 15 20 0) (uuid "aaaa0001-0000-0000-0000-000000000001"))
  (label "VMID" (at 25 20 0) (uuid "aaaa0002-0000-0000-0000-000000000002"))
  (label "VMID" (at 15 20 0) (uuid "aaaa0003-0000-0000-0000-000000000003"))
  (label "VMID" (at 25 20 0) (uuid "aaaa0004-0000-0000-0000-000000000004"))
  (wire (pts (xy 10 20) (xy 15 20)) (uuid "bbbb0001-0000-0000-0000-000000000001"))
)`;

const PCB_ONLY_R1 = `(kicad_pcb (version 20240108)
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
  )
  (net 0 "")
  (net 1 "VMID")
  (footprint "Resistor_SMD:R_0603_1608Metric" (layer "F.Cu") (at 50 50 0)
    (locked yes)
    (uuid "fp-r1")
    (property "Reference" "R1" (at 0 -1.5 0))
    (property "Value" "10k" (at 0 1.5 0))
    (pad "1" smd roundrect (at -0.8 0) (size 0.8 0.9) (layers "F.Cu") (net 1 "VMID"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.8 0.9) (layers "F.Cu"))
  )
  (segment (start 49.2 50) (end 55 50) (width 0.25) (layer "F.Cu") (net 1) (uuid "seg-1"))
)`;

const XML_NETLIST = `<?xml version="1.0" encoding="UTF-8"?>
<export version="E">
  <components>
    <comp ref="R1">
      <value>10k</value>
      <footprint>Resistor_SMD:R_0603_1608Metric</footprint>
      <libsource lib="Device" part="R"/>
      <sheetpath names="/power/" tstamps="/0001/"/>
      <tstamps>11111111-1111-1111-1111-111111111111</tstamps>
    </comp>
    <comp ref="R2">
      <value>4.7k</value>
      <footprint>Resistor_SMD:R_0603_1608Metric</footprint>
      <libsource lib="Device" part="R"/>
      <sheetpath names="/power/" tstamps="/0001/"/>
      <tstamps>22222222-2222-2222-2222-222222222222</tstamps>
    </comp>
  </components>
  <nets>
    <net code="1" name="VMID">
      <node ref="R1" pin="1" pinfunction="A" pintype="passive"/>
      <node ref="R2" pin="1" pinfunction="B" pintype="passive"/>
    </net>
  </nets>
</export>`;

describe("DesignRevision four-view capture", () => {
  test("schematic-only component survives capture alongside a PCB and parity flags it", () => {
    const rev = captureDesignRevision({
      files: [
        { path: "board.kicad_sch", content: SCH_TWO_VMID },
        { path: "board.kicad_pcb", content: PCB_ONLY_R1 },
      ],
      kicadXmlNetlist: XML_NETLIST,
    });

    expect(rev.schematicIntent.present).toBe(true);
    expect(rev.schematicIntent.components.map((c) => c.ref)).toEqual(["R1", "R2"]);
    expect(rev.pcbAssignments.present).toBe(true);
    expect(rev.pcbAssignments.components.map((c) => c.ref)).toEqual(["R1"]);
    expect(rev.pcbAssignments.components[0]?.locked).toBe(true);
    expect(rev.physicalCopper.tracks.length).toBe(1);

    // Pin number and signal name are preserved as distinct fields
    const r1 = rev.schematicIntent.components.find((c) => c.ref === "R1");
    expect(r1?.sheetInstancePath).toBe("/power/");
    expect(r1?.pins[0]).toEqual({ pinNumber: "1", signalName: "A", electricalType: "passive" });

    // Explicit parity detects R2 missing from PCB and R2.1 missing from VMID net
    const parity = compareSchematicPcbParity(rev);
    expect(parity.status).toBe("mismatched");
    expect(parity.schematicOnlyComponents).toEqual(["R2"]);
    expect(parity.pcbOnlyComponents).toEqual([]);
    expect(parity.netMembershipMismatches).toEqual([
      { net: "VMID", schematicOnlyPins: ["R2.1"], pcbOnlyPins: [] },
    ]);
  });

  test("two vs four VMID labels produce a non-empty nativeObjects multiset delta", () => {
    const rev2 = captureDesignRevision({
      files: [{ path: "board.kicad_sch", content: SCH_TWO_VMID }],
    });
    const rev4 = captureDesignRevision({
      files: [{ path: "board.kicad_sch", content: SCH_FOUR_VMID }],
    });

    expect(rev2.revisionId).not.toBe(rev4.revisionId);
    const diff = diffDesignRevisions(rev2, rev4);
    expect(diff.nativeObjects.added.length).toBe(2);
    expect(diff.nativeObjects.removed.length).toBe(0);
    expect(diff.nativeObjects.added.every((e) => e.kind === "label" && e.name === "VMID")).toBe(true);
  });

  test("paired delete + add at different positions is detected by nativeObjects multiset diff", () => {
    const a = captureDesignRevision({
      files: [
        {
          path: "sheet.kicad_sch",
          content: `(kicad_sch (label "VMID" (at 10 20 0) (uuid "u1")))`,
        },
      ],
    });
    const b = captureDesignRevision({
      files: [
        {
          path: "sheet.kicad_sch",
          content: `(kicad_sch (label "VMID" (at 30 40 0) (uuid "u2")))`,
        },
      ],
    });
    const delta = diffNativeObjects(a.nativeObjects, b.nativeObjects);
    expect(delta.added.length).toBe(1);
    expect(delta.removed.length).toBe(1);
    expect(delta.unchangedCount).toBe(0);
  });

  test("PCB-only board marks parity inapplicable rather than matched", () => {
    const rev = captureDesignRevision({
      files: [{ path: "board.kicad_pcb", content: PCB_ONLY_R1 }],
    });
    const parity = compareSchematicPcbParity(rev);
    expect(parity.status).toBe("inapplicable");
    expect(parity.reason).toContain("No schematic source");
  });

  test("read-only directory capture leaves a read-only KiCad folder untouched", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fabdesk-ro-rev-"));
    try {
      await writeFile(join(dir, "demo.kicad_sch"), SCH_TWO_VMID);
      await writeFile(join(dir, "demo.kicad_pcb"), PCB_ONLY_R1);
      await writeFile(join(dir, "untracked.txt"), "keep-me");
      const beforeEntries = (await readdir(dir)).sort();
      const beforeSch = await readFile(join(dir, "demo.kicad_sch"), "utf8");

      // Make the directory read-only to prove zero writes occur
      await chmod(dir, 0o555);
      const rev = await captureDesignRevisionFromDirectory(dir);
      expect(rev.sourceFiles.map((f) => f.path)).toEqual(["demo.kicad_pcb", "demo.kicad_sch"]);
      expect(rev.schematicIntent.components.length).toBe(2);
      expect(rev.pcbAssignments.components.length).toBe(1);

      await chmod(dir, 0o755);
      const afterEntries = (await readdir(dir)).sort();
      const afterSch = await readFile(join(dir, "demo.kicad_sch"), "utf8");
      expect(afterEntries).toEqual(beforeEntries);
      expect(afterSch).toBe(beforeSch);
    } finally {
      await chmod(dir, 0o755).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });
});
