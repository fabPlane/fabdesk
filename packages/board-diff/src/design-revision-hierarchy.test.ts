import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureDesignRevisionFromDirectory,
  compareSchematicPcbParity,
  selectActiveSchematicSheets,
} from "./design-revision";

const SINGLE_SHEET_SCH = `(kicad_sch (version 20250114) (generator "eeschema")
  (symbol (lib_id "Device:R") (at 100 100 0) (uuid "11111111-1111-1111-1111-111111111111")
    (property "Reference" "R1" (at 100 95 0))
    (property "Value" "1k" (at 100 105 0))
    (property "Footprint" "Resistor_SMD:R_0603_1608Metric" (at 100 110 0))
  )
)
`;

const ROOT_WITH_SUBSHEET = `(kicad_sch (version 20250114) (generator "eeschema")
  (sheet (at 50 50) (size 20 20) (uuid "22222222-2222-2222-2222-222222222222")
    (property "Sheetname" "Power" (at 50 48 0))
    (property "Sheetfile" "sheets/power.kicad_sch" (at 50 72 0))
  )
  (symbol (lib_id "Device:R") (at 100 100 0) (uuid "11111111-1111-1111-1111-111111111111")
    (property "Reference" "R1" (at 100 95 0))
    (property "Value" "1k" (at 100 105 0))
    (property "Footprint" "Resistor_SMD:R_0603_1608Metric" (at 100 110 0))
  )
)
`;

const SUBSHEET_POWER = `(kicad_sch (version 20250114) (generator "eeschema")
  (symbol (lib_id "Device:C") (at 80 80 0) (uuid "33333333-3333-3333-3333-333333333333")
    (property "Reference" "C1" (at 80 75 0))
    (property "Value" "100nF" (at 80 85 0))
    (property "Footprint" "Capacitor_SMD:C_0603_1608Metric" (at 80 90 0))
  )
)
`;

const DUPLICATE_IN_ACTIVE_SCH = `(kicad_sch (version 20250114) (generator "eeschema")
  (symbol (lib_id "Device:R") (at 100 100 0) (uuid "11111111-1111-1111-1111-111111111111")
    (property "Reference" "R1" (at 100 95 0))
    (property "Value" "1k" (at 100 105 0))
    (property "Footprint" "Resistor_SMD:R_0603_1608Metric" (at 100 110 0))
  )
  (symbol (lib_id "Device:R") (at 120 100 0) (uuid "44444444-4444-4444-4444-444444444444")
    (property "Reference" "R1" (at 120 95 0))
    (property "Value" "1k" (at 120 105 0))
    (property "Footprint" "Resistor_SMD:R_0603_1608Metric" (at 120 110 0))
  )
)
`;

const MATCHING_PCB = `(kicad_pcb (version 20241229) (generator "pcbnew")
  (net 0 "")
  (net 1 "SIG1")
  (footprint "Resistor_SMD:R_0603_1608Metric" (layer "F.Cu") (at 10 10)
    (property "Reference" "R1")
    (property "Value" "1k")
    (pad "1" smd roundrect (at -0.8 0) (size 0.8 0.95) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "SIG1"))
  )
)
`;

const MATCHING_XML = `<?xml version="1.0" encoding="UTF-8"?>
<export version="E">
  <components>
    <comp ref="R1">
      <value>1k</value>
      <footprint>Resistor_SMD:R_0603_1608Metric</footprint>
    </comp>
  </components>
  <nets>
    <net code="1" name="SIG1">
      <node ref="R1" pin="1"/>
    </net>
  </nets>
</export>`;

describe("#191: active schematic hierarchy scoping for structural parity", () => {
  test("ignores unreferenced backup schematics in scratch/ and unpacked/ directories", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parity-backup-"));
    try {
      await writeFile(join(dir, "board.kicad_pcb"), MATCHING_PCB);
      await writeFile(join(dir, "board.kicad_sch"), SINGLE_SHEET_SCH);
      await mkdir(join(dir, "scratch", "unpacked-rev1.1"), { recursive: true });
      await writeFile(join(dir, "scratch", "compiled-original.kicad_sch"), SINGLE_SHEET_SCH);
      await writeFile(join(dir, "scratch", "unpacked-rev1.1", "board.kicad_sch"), SINGLE_SHEET_SCH);

      const rev = await captureDesignRevisionFromDirectory(dir, {
        kicadXmlNetlist: MATCHING_XML,
        rootSchematic: "board.kicad_sch",
      });
      const parity = compareSchematicPcbParity(rev);
      expect(parity.status).toBe("matched");
      expect(parity.ambiguousMatches).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("preserves legitimate nested sub-sheets while excluding unrelated backups", () => {
    const active = selectActiveSchematicSheets(
      [
        { path: "board.kicad_sch", text: ROOT_WITH_SUBSHEET },
        { path: "sheets/power.kicad_sch", text: SUBSHEET_POWER },
        { path: "backups/old-board.kicad_sch", text: SINGLE_SHEET_SCH },
      ],
      "board.kicad_pcb",
    );
    expect(active.map((s) => s.path)).toEqual(["board.kicad_sch", "sheets/power.kicad_sch"]);
  });

  test("still reports genuine duplicate references inside the active root schematic", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parity-dup-"));
    try {
      await writeFile(join(dir, "board.kicad_pcb"), MATCHING_PCB);
      await writeFile(join(dir, "board.kicad_sch"), DUPLICATE_IN_ACTIVE_SCH);

      const rev = await captureDesignRevisionFromDirectory(dir, {
        kicadXmlNetlist: MATCHING_XML,
        rootSchematic: "board.kicad_sch",
      });
      const parity = compareSchematicPcbParity(rev);
      expect(parity.status).toBe("mismatched");
      expect(parity.ambiguousMatches.length).toBeGreaterThan(0);
      expect(parity.ambiguousMatches[0]?.ref).toBe("R1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
