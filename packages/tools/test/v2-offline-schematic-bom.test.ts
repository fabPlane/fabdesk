import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRegistry, createV2Registry, makeContext } from "../src";
import { mockServices, tempProject } from "./mock-services";

const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function offlineContext(project: Awaited<ReturnType<typeof tempProject>>, mode: "edit" | "review" = "edit") {
  const base = mockServices([project]);
  const services = {
    ...base,
    kicad: {
      ...base.kicad,
      resolveCli: async () => null,
    },
    design: {
      ...base.design,
      status: async () => ({ url: "http://127.0.0.1:1", ok: false, reason: "ECONNREFUSED" }),
      query: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:1");
      },
      schematicInspect: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:1");
      },
    },
  };
  return makeContext({ services, project, accessMode: mode });
}

const KICAD9_ROOT_SCH = `(kicad_sch
  (version 20250114)
  (generator "eeschema")
  (generator_version "9.0")
  (uuid "10000000-0000-4000-8000-000000000001")
  (lib_symbols
    (symbol "Device:R"
      (symbol "R_1_1"
        (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))
      )
    )
    (symbol "Device:Opamp_Dual"
      (symbol "Opamp_Dual_1_1"
        (pin input line (at -5.08 2.54 0) (length 2.54) (name "+") (number "3"))
      )
      (symbol "Opamp_Dual_2_1"
        (pin input line (at -5.08 2.54 0) (length 2.54) (name "+") (number "5"))
      )
    )
    (symbol "power:GND"
      (power)
      (symbol "GND_0_1"
        (pin power_in line (at 0 0 90) (length 0) (name "GND") (number "1"))
      )
    )
  )
  (wire (pts (xy 100 96.19) (xy 110 96.19)))
  (label "VIN" (at 110 96.19 0))
  (global_label "SYS_EN" (at 120 96.19 0))
  (symbol (lib_id "Device:R") (at 100 100 0) (unit 1) (in_bom yes) (on_board yes) (dnp no)
    (uuid "a0000000-0000-4000-8000-000000000001")
    (property "Reference" "R1" (at 102 100 0))
    (property "Value" "10k" (at 102 102 0))
    (property "Footprint" "Resistor_SMD:R_0603" (at 100 100 0))
    (property "MPN" "RC0603FR-0710KL" (at 100 100 0))
    (property "Manufacturer" "Yageo" (at 100 100 0))
  )
  (symbol (lib_id "Device:R") (at 120 100 90) (unit 1) (in_bom yes) (on_board yes) (dnp yes)
    (uuid "a0000000-0000-4000-8000-000000000002")
    (property "Reference" "R2" (at 122 100 0))
    (property "Value" "4.7k" (at 122 102 0))
    (property "Footprint" "Resistor_SMD:R_0603" (at 120 100 0))
  )
  (symbol (lib_id "Device:Opamp_Dual") (at 140 100 0) (unit 1) (in_bom yes) (on_board yes) (dnp no)
    (uuid "a0000000-0000-4000-8000-000000000003")
    (property "Reference" "U1" (at 140 96 0))
    (property "Value" "LM358" (at 140 104 0))
    (property "Footprint" "Package_SO:SOIC-8" (at 140 100 0))
  )
  (symbol (lib_id "Device:Opamp_Dual") (at 160 100 0) (unit 2) (in_bom yes) (on_board yes) (dnp no)
    (uuid "a0000000-0000-4000-8000-000000000004")
    (property "Reference" "U1" (at 160 96 0))
    (property "Value" "LM358" (at 160 104 0))
    (property "Footprint" "Package_SO:SOIC-8" (at 160 100 0))
  )
  (symbol (lib_id "power:GND") (at 100 103.81 0) (unit 1) (in_bom yes) (on_board yes) (dnp no)
    (uuid "a0000000-0000-4000-8000-000000000005")
    (property "Reference" "#PWR01" (at 100 106 0))
    (property "Value" "GND" (at 100 108 0))
  )
  (sheet (at 50 50) (size 20 15)
    (uuid "20000000-0000-4000-8000-000000000001")
    (property "Sheetname" "Ch1" (at 50 49 0))
    (property "Sheetfile" "channel.kicad_sch" (at 50 66 0))
  )
  (sheet (at 80 50) (size 20 15)
    (uuid "20000000-0000-4000-8000-000000000002")
    (property "Sheetname" "Ch2" (at 80 49 0))
    (property "Sheetfile" "channel.kicad_sch" (at 80 66 0))
  )
)
`;

const CHANNEL_SUBSHEET_SCH = `(kicad_sch
  (version 20250114)
  (generator "eeschema")
  (generator_version "9.0")
  (uuid "30000000-0000-4000-8000-000000000001")
  (lib_symbols
    (symbol "Device:R"
      (symbol "R_1_1"
        (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))
        (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))
      )
    )
  )
  (hierarchical_label "CH_OUT" (at 50 46.19 0))
  (symbol (lib_id "Device:R") (at 50 50 0) (unit 1) (in_bom yes) (on_board yes) (dnp no)
    (uuid "b0000000-0000-4000-8000-000000000001")
    (property "Reference" "R100" (at 52 50 0))
    (property "Value" "1k" (at 52 52 0))
    (property "Footprint" "Resistor_SMD:R_0603" (at 50 50 0))
    (instances
      (project "board"
        (path "/10000000-0000-4000-8000-000000000001/20000000-0000-4000-8000-000000000001"
          (reference "R101") (unit 1))
        (path "/10000000-0000-4000-8000-000000000001/20000000-0000-4000-8000-000000000002"
          (reference "R201") (unit 1))
      )
    )
  )
)
`;

const KICAD9_PCB = `(kicad_pcb
  (version 20241229)
  (generator "pcbnew")
  (generator_version "9.0")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "VIN")
  (net 2 "GND")
  (footprint "Resistor_SMD:R_0603"
    (layer "F.Cu")
    (at 10 20 90)
    (property "Reference" "R1" (at 0 -1 0) (layer "F.SilkS"))
    (property "Value" "10k" (at 0 1 0) (layer "F.Fab"))
    (property "MPN" "RC0603FR-0710KL" (at 0 0 0) (layer "F.Fab"))
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "VIN"))
    (pad "2" smd rect (at 0.8 0) (size 0.8 0.8) (layers "F.Cu") (net 2 "GND"))
  )
  (footprint "Resistor_SMD:R_0603"
    (layer "B.Cu")
    (at 30 20 180)
    (attr smd dnp)
    (property "Reference" "R2" (at 0 -1 0) (layer "B.SilkS"))
    (property "Value" "4.7k" (at 0 1 0) (layer "B.Fab"))
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "B.Cu") (net 1 "VIN"))
  )
)
`;

const KICAD10_99_PCB = `(kicad_pcb
  (version 20261025)
  (generator "pcbnew")
  (generator_version "10.99")
  (layers
    (0 "F.Cu" signal)
    (2 "B.Cu" signal)
    (25 "Edge.Cuts" user)
  )
  (footprint "Resistor_SMD:R_0603"
    (layer "F.Cu")
    (transform (translate 10 20) (rotate 90) (scale 1 1))
    (property "Reference" "R1" (at 0 -1 0) (layer "F.SilkS"))
    (property "Value" "10k" (at 0 1 0) (layer "F.Fab"))
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu") (net "VIN"))
    (pad "2" smd rect (at 0.8 0) (size 0.8 0.8) (layers "F.Cu") (net "GND"))
  )
)
`;

describe("PR 4: offline schematic hierarchy inspection and read-only BOM extraction", () => {
  test("parses KiCad 9 hierarchical schematic with repeat instances, multi-unit dedup, DNP, and sheet-local connectivity offline", async () => {
    const project = await tempProject("pr4-hier");
    await writeFile(join(project.dir, "board.kicad_sch"), KICAD9_ROOT_SCH);
    await writeFile(join(project.dir, "channel.kicad_sch"), CHANNEL_SUBSHEET_SCH);
    const rootBefore = digest(await readFile(join(project.dir, "board.kicad_sch")));
    const subBefore = digest(await readFile(join(project.dir, "channel.kicad_sch")));

    const reg = createV2Registry();
    const ctx = offlineContext(project, "review");
    const res = await reg.invoke("schematic_inspect", {}, () => ctx);
    expect(res.isError).toBeFalsy();
    const data = res.json as Record<string, any>;

    // Explicit partial provenance — never claims a complete circuit offline.
    expect(data["reader"]).toBe("file");
    expect(data["scope"]).toBe("saved-schematic-partial");
    expect(data["complete"]).toBe(false);
    expect(data["hierarchyResolved"]).toBe(true);
    expect(data["unavailable"]["full_netlist"]).toBeTruthy();

    // 3 sheet instances: root + Ch1 + Ch2
    expect(data["hierarchy"]["counts"]["sheets"]).toBe(3);
    expect(data["hierarchy"]["sheets"].map((s: any) => s.hierarchyPath)).toEqual(["/", "/Ch1/", "/Ch2/"]);

    // Components: R1, R2 (DNP), R101, R201, U1 (merged units [1, 2]); #PWR01 excluded.
    const comps = data["components"]["rows"] as Array<Record<string, any>>;
    expect(comps.map((c) => c["ref"])).toEqual(["R1", "R2", "R101", "R201", "U1"]);
    expect(comps.find((c) => c["ref"] === "U1")?.["units"]).toEqual([1, 2]);
    expect(comps.find((c) => c["ref"] === "R2")?.["dnp"]).toBe(true);
    expect(data["unresolved"]["duplicateReferences"]).toEqual([]);
    expect(data["unresolved"]["missingLibraries"]).toEqual([]);

    // Sheet-local connectivity: R1.1 wired to VIN, R1.2 connected to GND power symbol;
    // hierarchical CH_OUT stays scoped to each independent sheet instance (/Ch1/ and /Ch2/).
    const nets = data["nets"]["rows"] as Array<Record<string, any>>;
    expect(nets.find((n) => n["name"] === "VIN")?.["connectedPins"]).toEqual(["R1.1"]);
    expect(nets.find((n) => n["name"] === "GND")?.["connectedPins"]).toEqual(["R1.2"]);
    const chOutNets = nets.filter((n) => n["name"] === "CH_OUT");
    expect(chOutNets).toHaveLength(2);
    expect(chOutNets.find((n) => n["sheets"].includes("/Ch1/"))?.["connectedPins"]).toEqual(["R101.1"]);
    expect(chOutNets.find((n) => n["sheets"].includes("/Ch2/"))?.["connectedPins"]).toEqual(["R201.1"]);

    // Read-only guarantee: source files untouched
    expect(digest(await readFile(join(project.dir, "board.kicad_sch")))).toBe(rootBefore);
    expect(digest(await readFile(join(project.dir, "channel.kicad_sch")))).toBe(subBefore);
  });

  test("labels missing sheets, missing lib_symbols, duplicate references, and unannotated references explicitly", async () => {
    const project = await tempProject("pr4-unresolved");
    const sch = `(kicad_sch
      (version 20260206)
      (generator "eeschema")
      (generator_version "10.0")
      (uuid "40000000-0000-4000-8000-000000000001")
      (lib_symbols)
      (symbol (lib_id "Custom:MissingLib") (at 10 10 0) (unit 1) (in_bom yes) (on_board yes) (dnp no)
        (uuid "c1")
        (property "Reference" "R1" (at 10 10 0))
        (property "Value" "10k" (at 10 12 0))
      )
      (symbol (lib_id "Custom:MissingLib") (at 20 10 0) (unit 1) (in_bom yes) (on_board yes) (dnp no)
        (uuid "c2")
        (property "Reference" "R1" (at 20 10 0))
        (property "Value" "10k" (at 20 12 0))
      )
      (symbol (lib_id "Custom:MissingLib") (at 30 10 0) (unit 1) (in_bom yes) (on_board yes) (dnp no)
        (uuid "c3")
        (property "Reference" "R?" (at 30 10 0))
        (property "Value" "1k" (at 30 12 0))
      )
      (sheet (at 50 50) (size 20 15)
        (uuid "50000000-0000-4000-8000-000000000001")
        (property "Sheetname" "MissingSub" (at 50 49 0))
        (property "Sheetfile" "does_not_exist.kicad_sch" (at 50 66 0))
      )
    )`;
    await writeFile(join(project.dir, "board.kicad_sch"), sch);

    const reg = createV2Registry();
    const ctx = offlineContext(project);
    const res = await reg.invoke("schematic_inspect", {}, () => ctx);
    const data = res.json as Record<string, any>;
    expect(data["complete"]).toBe(false);
    expect(data["hierarchyResolved"]).toBe(false);
    expect(data["unresolved"]["hierarchy"].some((h: string) => h.includes("does_not_exist.kicad_sch"))).toBe(true);
    expect(data["unresolved"]["missingLibraries"]).toEqual(["Custom:MissingLib"]);
    expect(data["unresolved"]["duplicateReferences"]).toEqual(["R1"]);
    expect(data["unresolved"]["unannotatedReferences"]).toEqual(["/:R?"]);
  });

  test("rejects malformed root schematic and unavailable traces/firmwareMcu offline", async () => {
    const project = await tempProject("pr4-bad-sch");
    await writeFile(join(project.dir, "board.kicad_sch"), "(not_a_schematic broken");

    const reg = createV2Registry();
    const ctx = offlineContext(project);
    await expect(reg.invoke("schematic_inspect", {}, () => ctx)).rejects.toThrow(/Invalid or unreadable root schematic/i);

    await writeFile(join(project.dir, "board.kicad_sch"), KICAD9_ROOT_SCH);
    await writeFile(join(project.dir, "channel.kicad_sch"), CHANNEL_SUBSHEET_SCH);
    await expect(
      reg.invoke("schematic_inspect", { traces: [{ pin: "R1.1", targetNet: "VIN" }] }, () => ctx),
    ).rejects.toThrow(/requires kicad-cli/i);
    await expect(
      reg.invoke("schematic_inspect", { firmwareMcu: "U1" }, () => ctx),
    ).rejects.toThrow(/requires kicad-cli/i);
  });

  test("bom_extract extracts offline schematic BOM with repeat instances, DNP exclusions, and off-board parts", async () => {
    const project = await tempProject("pr4-bom-sch");
    await writeFile(join(project.dir, "board.kicad_sch"), KICAD9_ROOT_SCH);
    await writeFile(join(project.dir, "channel.kicad_sch"), CHANNEL_SUBSHEET_SCH);
    await writeFile(
      join(project.dir, "project.parts.json"),
      JSON.stringify({ schema: 1, parts: [{ id: "st1", ref: "ST1", kind: "standoff", name: "M3 standoff", qty: 4 }] }),
    );

    const reg = createV2Registry();
    const ctx = offlineContext(project, "review");
    const res = await reg.invoke("bom_extract", { includeDnp: true }, () => ctx);
    const data = res.json as Record<string, any>;

    expect(data["reader"]).toBe("file");
    expect(data["bomKind"]).toBe("partial-bom");
    expect(data["complete"]).toBe(false);
    expect(data["purchasingReady"]).toBe(false);
    expect(data["cartSyncAllowed"]).toBe(false);
    expect(data["coverage"][0]["status"]).toBe("saved-schematic");
    expect(data["unavailable"]["native_bom_export"]).toBeTruthy();

    // R1 (10k, qty 1), R101+R201 (1k, qty 2), U1 (LM358, qty 1), ST1 (offboard, qty 4). R2 is DNP -> excluded!
    const lines = data["lines"] as Array<Record<string, any>>;
    expect(lines.find((l) => l["refs"].includes("R1"))).toMatchObject({ qty: 1, mpn: "RC0603FR-0710KL" });
    expect(lines.find((l) => l["refs"].includes("R101"))).toMatchObject({ refs: ["R101", "R201"], qty: 2 });
    expect(lines.find((l) => l["refs"].includes("U1"))).toMatchObject({ qty: 1 });
    expect(lines.find((l) => l["refs"].includes("ST1"))).toMatchObject({ source: "offboard", qty: 4 });
    expect(lines.some((l) => l["refs"].includes("R2"))).toBe(false);

    expect(data["excluded"]["count"]).toBe(1);
    expect(data["excluded"]["items"]).toEqual([
      expect.objectContaining({ ref: "R2", reasons: ["dnp"] }),
    ]);

    // Named variant offline fails closed rather than silently returning default variant.
    await expect(reg.invoke("bom_extract", { variant: "production" }, () => ctx)).rejects.toThrow(/requires kicad-cli/i);
  });

  test("bom_extract marks PCB-only project as board-inventory and never purchasing-ready", async () => {
    const project = await tempProject("pr4-bom-pcb-only");
    await rm(join(project.dir, "circuit.netlist.json"), { force: true });
    await writeFile(join(project.dir, "board.kicad_pcb"), KICAD9_PCB);
    const pcbBefore = digest(await readFile(join(project.dir, "board.kicad_pcb")));

    const reg = createV2Registry();
    const ctx = offlineContext(project, "review");
    const res = await reg.invoke("bom_extract", { includeDnp: true }, () => ctx);
    const data = res.json as Record<string, any>;

    expect(data["bomKind"]).toBe("board-inventory");
    expect(data["purchasingReady"]).toBe(false);
    expect(data["cartSyncAllowed"]).toBe(false);
    expect(data["complete"]).toBe(false);
    expect(data["coverage"][0]["status"]).toBe("pcb-inventory");
    expect(data["unavailable"]["purchasing_bom"]).toBeTruthy();

    await expect(createRegistry().invoke("export_bom", { allowPartial: true }, () => offlineContext(project)))
      .rejects.toThrow("inventory");
    // R1 fitted, R2 marked dnp in PCB attr
    expect(data["lines"]).toEqual([
      expect.objectContaining({ refs: ["R1"], qty: 1, name: "10k", mpn: "RC0603FR-0710KL" }),
    ]);
    expect(data["excluded"]["count"]).toBe(1);
    expect(data["excluded"]["items"][0]).toMatchObject({ ref: "R2", reasons: ["dnp"] });

    // Strictly read-only
    expect(digest(await readFile(join(project.dir, "board.kicad_pcb")))).toBe(pcbBefore);
  });

  test("bom_extract preserves multi-board assembly multipliers, unused/unresolved sources, and review-mode isolation offline", async () => {
    const project = await tempProject("pr4-bom-assembly");
    await mkdir(join(project.dir, "boards/io"), { recursive: true });
    await mkdir(join(project.dir, "boards/unused"), { recursive: true });
    await writeFile(join(project.dir, "boards/io/board.kicad_pcb"), KICAD10_99_PCB);
    await writeFile(join(project.dir, "boards/io/board.kicad_sch"), CHANNEL_SUBSHEET_SCH);
    await writeFile(join(project.dir, "boards/unused/board.kicad_pcb"), KICAD10_99_PCB);
    await writeFile(join(project.dir, "boards/unused/board.kicad_sch"), CHANNEL_SUBSHEET_SCH);
    await writeFile(
      join(project.dir, "fabplane.assembly.json"),
      JSON.stringify({
        contract: "fabplane.assembly.v1",
        sources: [
          { id: "io", name: "I/O", location: "project", directory: "boards/io" },
          { id: "unused", name: "Unused", location: "project", directory: "boards/unused" },
          {
            id: "missing",
            name: "Missing",
            location: "unresolved",
            provenance: { repository: "https://example.com/board", path: "missing" },
          },
        ],
        instances: [
          { id: "left", sourceId: "io", name: "Left" },
          { id: "right", sourceId: "io", name: "Right" },
          { id: "ext", sourceId: "missing", name: "External" },
        ],
        connections: [],
      }),
    );
    await writeFile(
      join(project.dir, "project.parts.json"),
      JSON.stringify({ schema: 1, parts: [{ id: "h1", ref: "H1", kind: "fastener", name: "M3 screw", qty: 6 }] }),
    );

    const reg = createV2Registry();
    const ctx = offlineContext(project, "review");
    const res = await reg.invoke("bom_extract", {}, () => ctx);
    const data = res.json as Record<string, any>;

    expect(data["complete"]).toBe(false);
    expect(data["bomKind"]).toBe("partial-bom");
    expect(data["coverage"].map((c: any) => [c.status, c.multiplier, c.componentCount])).toEqual([
      ["saved-schematic", 2, 1],
      ["unused", 0, 0],
      ["unavailable", 1, 0],
    ]);
    expect(data["lines"]).toEqual([
      expect.objectContaining({ refs: ["left:R100", "right:R100"], qty: 2, name: "1k" }),
      expect.objectContaining({ source: "offboard", refs: ["H1"], qty: 6, name: "M3 screw" }),
    ]);
  });

  test("parity across KiCad 9 (at) and KiCad 10.99 (transform) rotated footprints in pcb_inspect", async () => {
    const p9 = await tempProject("pr4-parity-9");
    const p10 = await tempProject("pr4-parity-10");
    await writeFile(join(p9.dir, "board.kicad_pcb"), KICAD9_PCB);
    await writeFile(join(p10.dir, "board.kicad_pcb"), KICAD10_99_PCB);

    const reg = createV2Registry();
    const r9 = (await reg.invoke("pcb_inspect", { kinds: ["components", "pads"], references: ["R1"] }, () => offlineContext(p9))).json as Record<string, any>;
    const r10 = (await reg.invoke("pcb_inspect", { kinds: ["components", "pads"], references: ["R1"] }, () => offlineContext(p10))).json as Record<string, any>;

    const c9 = r9["results"]["components"]["rows"][0];
    const c10 = r10["results"]["components"]["rows"][0];
    expect({ x: c9.x, y: c9.y, rotation: c9.rotation, layer: c9.layer }).toEqual({
      x: c10.x,
      y: c10.y,
      rotation: c10.rotation,
      layer: c10.layer,
    });

    const pads9 = (r9["results"]["pads"]["rows"] as any[]).map((p) => ({ number: p.number, net: p.net, x: p.x, y: p.y }));
    const pads10 = (r10["results"]["pads"]["rows"] as any[]).map((p) => ({ number: p.number, net: p.net, x: p.x, y: p.y }));
    expect(pads9).toEqual(pads10);
    // Rotated 90 deg CCW around (10,20): local (-0.8, 0) -> (10, 20.8), local (0.8, 0) -> (10, 19.2)
    expect(pads9).toEqual([
      { number: "1", net: "VIN", x: 10, y: 20.8 },
      { number: "2", net: "GND", x: 10, y: 19.2 },
    ]);
  });

  test("P0/P1: native bom_extract forwards variant, isolates variant revisions, captures exclusions, and rejects non-native variants", async () => {
    const project = await tempProject("pr4-native-variants");
    await writeFile(join(project.dir, "board.kicad_sch"), KICAD9_ROOT_SCH);
    await writeFile(
      join(project.dir, "board.kicad_pro"),
      JSON.stringify({ schematic: { variants: ["production", { name: "prototype" }] } }),
    );
    const services = mockServices([project]);
    const calls: Array<{ variant?: string; includeDnp?: boolean }> = [];
    const csvHeader =
      "Reference,Value,Footprint,MPN,Manufacturer,QUANTITY,DNP,EXCLUDE_FROM_BOM,EXCLUDE_FROM_BOARD\n";
    services.kicad.exportOwnedSchematicBom = async (_cli, options) => {
      calls.push({
        ...(options.variant !== undefined ? { variant: options.variant } : {}),
        ...(options.includeDnp !== undefined ? { includeDnp: options.includeDnp } : {}),
      });
      const text = await readFile(join(options.projectDir, "board.kicad_sch"), "utf8");
      const csv =
        options.variant === "production"
          ? csvHeader +
            "R1,10k,Resistor_SMD:R_0603,RC0603,Yageo,1,0,0,0\n" +
            "R2,10k,Resistor_SMD:R_0603,RC0603,Yageo,1,0,0,0\n" +
            "TP1,TP,TestPoint:TP,,,1,0,1,0\n"
          : csvHeader +
            "R1,10k,Resistor_SMD:R_0603,RC0603,Yageo,1,0,0,0\n" +
            "R2,10k,Resistor_SMD:R_0603,RC0603,Yageo,1,1,0,0\n" +
            "TP1,TP,TestPoint:TP,,,1,0,1,0\n" +
            "FID1,FID,Fiducial:F,,,1,0,0,1\n";
      return {
        sourceRevision: digest(text),
        sourceFiles: [{ path: "board.kicad_sch", sha256: digest(text) }],
        csv,
      };
    };

    const reg = createV2Registry();
    const ctx = makeContext({ services, project });

    // Default variant: R1 fitted (qty 1), R2 DNP + TP1 exclude_from_bom + FID1 exclude_from_board captured in excluded.
    const defRes = (await reg.invoke("bom_extract", { includeDnp: true }, () => ctx)).json as Record<string, any>;
    expect(defRes["reader"]).toBe("kicad-cli");
    expect(defRes["bomKind"]).toBe("assembly-bom");
    expect(defRes["purchasingReady"]).toBe(true);
    expect(defRes["variant"]).toBeNull();
    expect(defRes["lines"]).toEqual([expect.objectContaining({ refs: ["R1"], qty: 1 })]);
    expect(defRes["excluded"]["count"]).toBe(3);
    expect(defRes["excluded"]["items"]).toEqual([
      expect.objectContaining({ ref: "R2", reasons: ["dnp"] }),
      expect.objectContaining({ ref: "TP1", reasons: ["exclude_from_bom"] }),
      expect.objectContaining({ ref: "FID1", reasons: ["exclude_from_board"] }),
    ]);

    // Named variant "production": forwards variant + includeDnp, returns qty 2 and distinct revision hash.
    const prodRes = (
      await reg.invoke("bom_extract", { variant: "production", includeDnp: true }, () => ctx)
    ).json as Record<string, any>;
    expect(prodRes["variant"]).toBe("production");
    expect(prodRes["purchasingReady"]).toBe(true);
    expect(prodRes["lines"]).toEqual([expect.objectContaining({ refs: ["R1", "R2"], qty: 2 })]);
    expect(prodRes["excluded"]["count"]).toBe(1);
    expect(prodRes["excluded"]["items"]).toEqual([
      expect.objectContaining({ ref: "TP1", reasons: ["exclude_from_bom"] }),
    ]);
    expect(prodRes["revision"]).not.toBe(defRes["revision"]);
    expect(calls).toEqual([
      { includeDnp: true },
      { variant: "production", includeDnp: true },
    ]);

    const selection = { variant: "production", expectedRevision: prodRes["revision"] };
    const ui = createRegistry();
    const displayed = await ui.invoke("bom_read", { variant: "production" }, () => ctx);
    expect(displayed.json).toMatchObject({ variant: "production", revision: prodRes["revision"], lines: prodRes["lines"] });
    await ui.invoke("export_bom", selection, () => ctx);
    const csv = await readFile(join(project.dir, "exports/bom.csv"), "utf8");
    await reg.invoke("board_export", {
      target: "bom", variant: "production", expectedBomRevision: prodRes["revision"],
    }, () => ctx);
    expect(await readFile(join(project.dir, "exports/bom.csv"), "utf8")).toBe(csv);
    expect(JSON.parse(await readFile(join(project.dir, "exports/bom.coverage.json"), "utf8")))
      .toMatchObject({ variant: "production", revision: prodRes["revision"], lines: prodRes["lines"] });
    await expect(ui.invoke("export_bom", { expectedRevision: prodRes["revision"] }, () => ctx))
      .rejects.toThrow("changed");
    services.cloud = {
      signedIn: () => true,
      client: () => ({}),
      syncBom: async (_project: unknown, snapshot: unknown, options: unknown) => {
        expect(snapshot).toMatchObject({ variant: "production", revision: prodRes["revision"], lines: prodRes["lines"] });
        expect(options).toMatchObject(selection);
        throw new Error("verified shopping snapshot");
      },
    } as never;
    await expect(createV2Registry({ includeShopping: true }).invoke("shopping_list",
      { action: "sync_bom", ...selection }, () => ctx)).rejects.toThrow("verified shopping snapshot");

    // Undeclared variant rejected even with kicad-cli.
    await expect(reg.invoke("bom_extract", { variant: "nonexistent" }, () => ctx)).rejects.toThrow(/not declared/i);

    // Non-native sources (netlist-only / PCB-only) reject named variants.
    const netlistOnly = await tempProject("pr4-netlist-variant");
    const netCtx = makeContext({ services: mockServices([netlistOnly]), project: netlistOnly });
    await expect(reg.invoke("bom_extract", { variant: "production" }, () => netCtx)).rejects.toThrow(
      /requires a native KiCad schematic/i,
    );
  });

  test("P1: multi-unit symbols resolve only matching unit + shared pins and independent hierarchical sheets never merge", async () => {
    const project = await tempProject("pr4-multiunit-hier");
    const rootSch = `(kicad_sch
      (version 20250114)
      (generator "eeschema")
      (generator_version "9.0")
      (uuid "10000000-0000-4000-8000-000000000010")
      (lib_symbols)
      (sheet (at 20 20) (size 20 15)
        (uuid "20000000-0000-4000-8000-00000000000a")
        (property "Sheetname" "A" (at 20 19 0))
        (property "Sheetfile" "sub.kicad_sch" (at 20 36 0))
      )
      (sheet (at 60 20) (size 20 15)
        (uuid "20000000-0000-4000-8000-00000000000b")
        (property "Sheetname" "B" (at 60 19 0))
        (property "Sheetfile" "sub.kicad_sch" (at 60 36 0))
      )
    )`;
    const subSch = `(kicad_sch
      (version 20250114)
      (generator "eeschema")
      (generator_version "9.0")
      (uuid "30000000-0000-4000-8000-000000000010")
      (lib_symbols
        (symbol "Logic:DualBuf"
          (symbol "DualBuf_0_1"
            (pin power_in line (at 0 5.08 270) (length 1.27) (name "VCC") (number "8"))
          )
          (symbol "DualBuf_1_1"
            (pin input line (at -5.08 0 0) (length 1.27) (name "IN1") (number "1"))
          )
          (symbol "DualBuf_1_2"
            (pin input line (at -5.08 0 0) (length 1.27) (name "ALT1") (number "99"))
          )
          (symbol "DualBuf_2_1"
            (pin input line (at -5.08 0 0) (length 1.27) (name "IN2") (number "4"))
          )
        )
      )
      (wire (pts (xy 94.92 100) (xy 90 100)))
      (hierarchical_label "IN" (at 90 100 0))
      (wire (pts (xy 100 94.92) (xy 100 90)))
      (global_label "VDD" (at 100 90 0))
      (symbol (lib_id "Logic:DualBuf") (at 100 100 0) (unit 1) (convert 1) (in_bom yes) (on_board yes) (dnp no)
        (uuid "d0000000-0000-4000-8000-000000000001")
        (property "Reference" "U1" (at 102 100 0))
        (property "Value" "74LVC2G17" (at 102 102 0))
        (instances
          (project "board"
            (path "/10000000-0000-4000-8000-000000000010/20000000-0000-4000-8000-00000000000a"
              (reference "U1") (unit 1))
            (path "/10000000-0000-4000-8000-000000000010/20000000-0000-4000-8000-00000000000b"
              (reference "U2") (unit 1))
          )
        )
      )
    )`;
    await writeFile(join(project.dir, "board.kicad_sch"), rootSch);
    await writeFile(join(project.dir, "sub.kicad_sch"), subSch);

    const reg = createV2Registry();
    const res = (await reg.invoke("schematic_inspect", {}, () => offlineContext(project))).json as Record<string, any>;
    const nets = res["nets"]["rows"] as Array<Record<string, any>>;

    // Hierarchical label "IN" must NOT merge across /A/ and /B/, and unit 1 must NOT get unit 2 pin 4 or body-style 2 pin 99!
    const inNets = nets.filter((n) => n["name"] === "IN");
    expect(inNets).toHaveLength(2);
    expect(inNets.find((n) => n["sheets"].includes("/A/"))).toMatchObject({
      scope: "hierarchical",
      sheets: ["/A/"],
      connectedPins: ["U1.1"],
    });
    expect(inNets.find((n) => n["sheets"].includes("/B/"))).toMatchObject({
      scope: "hierarchical",
      sheets: ["/B/"],
      connectedPins: ["U2.1"],
    });

    // Shared unit-0 pin 8 connects to global label VDD across both sheets.
    expect(nets.find((n) => n["name"] === "VDD")).toMatchObject({
      scope: "global",
      sheets: ["/A/", "/B/"],
      connectedPins: ["U1.8", "U2.8"],
    });
  });

  test("P1: real KiCad 9.0.8 and KiCad 10.99.0 BOM CSV outputs parse actual flag strings and recover KiCad 10 exclude_from_bom", async () => {
    const sch4 = `(kicad_sch
      (version 20250114)
      (generator "eeschema")
      (generator_version "9.0")
      (uuid "10000000-0000-4000-8000-000000000099")
      (lib_symbols)
      (symbol (lib_id "Device:R") (at 10 10 0) (unit 1) (in_bom yes) (on_board yes) (dnp no)
        (uuid "f1") (property "Reference" "R1" (at 10 10 0)) (property "Value" "10k" (at 10 12 0)) (property "Footprint" "Resistor_SMD:R_0603" (at 10 10 0)))
      (symbol (lib_id "Device:R") (at 20 10 0) (unit 1) (in_bom yes) (on_board yes) (dnp yes)
        (uuid "f2") (property "Reference" "R2" (at 20 10 0)) (property "Value" "4.7k" (at 20 12 0)) (property "Footprint" "Resistor_SMD:R_0603" (at 20 10 0)))
      (symbol (lib_id "Device:R") (at 30 10 0) (unit 1) (in_bom no) (on_board yes) (dnp no)
        (uuid "f3") (property "Reference" "R3" (at 30 10 0)) (property "Value" "0R" (at 30 12 0)) (property "Footprint" "Resistor_SMD:R_0603" (at 30 10 0)))
      (symbol (lib_id "Device:R") (at 40 10 0) (unit 1) (in_bom yes) (on_board no) (dnp no)
        (uuid "f4") (property "Reference" "R4" (at 40 10 0)) (property "Value" "1M" (at 40 12 0)) (property "Footprint" "Resistor_SMD:R_0603" (at 40 10 0)))
    )`;

    // Authentic CSV output captured from KiCad 9.0.8 with --include-excluded-from-bom
    const KICAD_9_0_8_CSV = [
      '"Reference","Value","Footprint","MPN","Manufacturer","LCSC","QUANTITY","DNP","EXCLUDE_FROM_BOM","EXCLUDE_FROM_BOARD"',
      '"R1","10k","Resistor_SMD:R_0603","","","","1","","",""',
      '"R2","4.7k","Resistor_SMD:R_0603","","","","1","DNP","",""',
      '"R3","0R","Resistor_SMD:R_0603","","","","1","","Excluded from BOM",""',
      '"R4","1M","Resistor_SMD:R_0603","","","","1","","","Excluded from board"',
    ].join("\n") + "\n";

    // Authentic CSV output captured from KiCad 10.99.0 (omits R3 because --include-excluded-from-bom is deprecated)
    const KICAD_10_99_CSV = [
      '"Reference","Value","Footprint","MPN","Manufacturer","LCSC","QUANTITY","DNP","EXCLUDE_FROM_BOM","EXCLUDE_FROM_BOARD"',
      '"R1","10k","Resistor_SMD:R_0603","","","","1","","",""',
      '"R2","4.7k","Resistor_SMD:R_0603","","","","1","DNP","",""',
      '"R4","1M","Resistor_SMD:R_0603","","","","1","","","Excluded from board"',
    ].join("\n") + "\n";

    const project = await tempProject("pr4-real-kicad-csv");
    await writeFile(join(project.dir, "board.kicad_sch"), sch4);
    await writeFile(
      join(project.dir, "board.kicad_pro"),
      JSON.stringify({ schematic: { variants: ["production"] } }),
    );
    const reg = createV2Registry();

    // 1. KiCad 9.0.8 CSV: all 3 exclusions parsed directly from native CSV flags.
    const svc9 = mockServices([project]);
    svc9.kicad.resolveCli = async () => ({ path: "/usr/bin/kicad-cli", version: "9.0.8" });
    svc9.kicad.exportOwnedSchematicBom = async (_cli, opts) => {
      const text = await readFile(join(opts.projectDir, "board.kicad_sch"), "utf8");
      return {
        sourceRevision: digest(text),
        sourceFiles: [{ path: "board.kicad_sch", sha256: digest(text) }],
        csv: KICAD_9_0_8_CSV,
      };
    };
    const res9 = (
      await reg.invoke("bom_extract", { includeDnp: true }, () => makeContext({ services: svc9, project }))
    ).json as Record<string, any>;
    expect(res9["lines"]).toEqual([expect.objectContaining({ refs: ["R1"], qty: 1, name: "10k" })]);
    expect(res9["excluded"]["count"]).toBe(3);
    expect(res9["excluded"]["items"]).toEqual([
      expect.objectContaining({ ref: "R2", reasons: ["dnp"] }),
      expect.objectContaining({ ref: "R3", reasons: ["exclude_from_bom"] }),
      expect.objectContaining({ ref: "R4", reasons: ["exclude_from_board"] }),
    ]);

    // 2. KiCad 10.99.0 CSV (default variant): R2 & R4 parsed from native CSV, R3 recovered from saved schematic.
    const svc10 = mockServices([project]);
    svc10.kicad.resolveCli = async () => ({ path: "/opt/fabplane/kicad/bin/kicad-cli", version: "10.99.0" });
    svc10.kicad.exportOwnedSchematicBom = async (_cli, opts) => {
      const text = await readFile(join(opts.projectDir, "board.kicad_sch"), "utf8");
      return {
        sourceRevision: digest(text),
        sourceFiles: [{ path: "board.kicad_sch", sha256: digest(text) }],
        csv: KICAD_10_99_CSV,
      };
    };
    const res10 = (
      await reg.invoke("bom_extract", { includeDnp: true }, () => makeContext({ services: svc10, project }))
    ).json as Record<string, any>;
    expect(res10["lines"]).toEqual([expect.objectContaining({ refs: ["R1"], qty: 1, name: "10k" })]);
    expect(res10["excluded"]["count"]).toBe(3);
    expect(res10["excluded"]["items"]).toEqual([
      expect.objectContaining({ ref: "R2", reasons: ["dnp"] }),
      expect.objectContaining({ ref: "R4", reasons: ["exclude_from_board"] }),
      expect.objectContaining({ ref: "R3", reasons: ["exclude_from_bom"] }),
    ]);

    // 3. KiCad 10.99.0 CSV (named variant): explicitly discloses incomplete exclude_from_bom enumeration.
    const res10Var = (
      await reg.invoke("bom_extract", { variant: "production", includeDnp: true }, () =>
        makeContext({ services: svc10, project }),
      )
    ).json as Record<string, any>;
    expect(res10Var["unavailable"]["excluded_from_bom_list"]).toMatch(/omits exclude_from_bom rows/i);
  });
});
