import { test, expect } from "bun:test";
import { join } from "node:path";
import { readFile, writeFile, copyFile } from "node:fs/promises";
import { captureDesignRevision, snapshotFromKicadPcb } from "@fabdesk/board-diff";
import { findKicadCli, inspectSchematicHierarchy, runKicadCli } from "@fabdesk/kicad";
import { firmwareReport } from "../src/v2/firmware";
import { reconcileAssembly } from "../src/v2/assembly-review";
import { verifyRequirements } from "../src/v2/requirements";
import { layoutReview, lintOptions } from "../src/v2/layout-review";
import { planPlacement, relativePlacement } from "../src/v2/placement";
import { createV2Registry } from "../src/v2";
import { mockServices, tempProject, contextFactory } from "./mock-services";
const pcb = `(kicad_pcb
(footprint "IC" (layer "F.Cu") (at 10 10 90) (property "Reference" "U1") (property "MPN" "ABC")
 (pad "1" smd rect (at 0 0) (size 1 1) (net "VCC"))
 (pad "2" smd rect (at 0 2) (size 1 1) (net "GND")))
(footprint "C" (layer "F.Cu") (at 30 30) (property "Reference" "C1")
 (pad "1" smd rect (at 0 0) (size 1 1) (net "VCC"))
 (pad "2" smd rect (at 1 0) (size 1 1) (net "GND")))
(segment (start 9 10)(end 11 10)(width 0.15)(layer "F.Cu")(net "X"))
(segment (start 10 10)(end 11 11)(width 0.15)(layer "F.Cu")(net "X"))
(via (at 2 2)(size 0.6)(drill 0.3)(net "X"))) `;
const xml = `<export><components><comp ref="U1"><value>MCU</value></comp><comp ref="C1"><value>100n</value></comp></components>
<nets><net name="VCC"><node ref="U1" pin="1"/><node ref="C1" pin="1"/></net>
<net name="GND"><node ref="U1" pin="2"/><node ref="C1" pin="2"/></net></nets></export>`;
test("XML/PCB requirements block rating, thermal, swap, distance and keepout failures", () => {
  const rev = captureDesignRevision({
    files: [{ path: "board.kicad_pcb", content: pcb }],
    kicadXmlNetlist: xml,
  });
  const report = verifyRequirements(rev, [
    { kind: "block", name: "sensor", refs: ["U1", "C1"] },
    { kind: "supply", source: "p1", ref: "U1", pin: "1", net: "VCC", volts: 5, maxV: 3.6 },
    { kind: "capacitor", source: "p2", ref: "C1", pin: "1", net: "VCC", volts: 5, maxV: 6.3 },
    { kind: "rail", net: "VCC", budgetA: 0.2, loadsA: { U1: 0.3 } },
    {
      kind: "ldo",
      source: "p1",
      ref: "U1",
      inputPin: "1",
      outputPin: "2",
      inputV: 5,
      outputV: 3,
      amps: 1,
      ambientC: 40,
      thetaJA: 60,
      maxC: 125,
    },
    { kind: "usb", ref: "U1", plusPin: "2", minusPin: "1", plusNet: "VCC", minusNet: "GND" },
    { kind: "decoupling", ref: "U1", pin: "1", cap: "C1", ground: "GND", maxMm: 3 },
    { kind: "rf", ref: "U1", marginMm: 0 },
    { kind: "noCopper", ref: "U2", marginMm: 0 },
  ]);
  expect(report.checks.map((c) => c.status)).toEqual([
    "passed",
    "blocked",
    "passed",
    "blocked",
    "blocked",
    "blocked",
    "blocked",
    "blocked",
    "unverified",
  ]);
});
test("advisory layout lint and relative placement use transformed pad geometry", () => {
  const report = layoutReview(
    snapshotFromKicadPcb(pcb),
    lintOptions.parse({ under: ["U1"], fanout: ["U1"] }),
  );
  expect(report.findings.map((f) => f.kind)).toEqual(
    expect.arrayContaining(["acute", "tee", "distant-return", "stub", "under-component"]),
  );
  expect(report.fanout.length).toBeGreaterThan(0);
  expect(report.placement.hpwlMm).toBeGreaterThan(0);
  const [move] = planPlacement(pcb, [
    relativePlacement.parse({
      kind: "decoupling",
      anchor: "U1",
      reference: "C1",
      pin: "1",
      ground: "GND",
    }),
  ]);
  expect(move!.position.x).toBeLessThan(15);
});
test("assembly report compares grouped refs, value, sourcing, side and rotation", () => {
  const r = reconcileAssembly(
    'Designators,Value,MPN\n"U1, R2",IC,DEF',
    "Ref,Val,Side,Rot\nU1,wrong,bottom,0\nC1,100n,top,0",
    pcb,
  );
  expect(r.findings.map((f) => f.field)).toEqual([
    "value",
    "MPN",
    "side",
    "rotation",
    "missing CPL",
    "missing BOM",
  ]);
});
test("BME280 label cannot decide an ambiguous strap", () => {
  const data =
    '<comp ref="U2"><value>BME280</value></comp><net name="a"><node ref="U2" pin="1"/><node ref="U2" pin="5"/></net><net name="b"><node ref="U2" pin="6"/><node ref="U2" pin="2"/></net><net name="SCL_0x77"><node ref="U2" pin="4"/><node ref="U1" pin="C4"/></net>';
  expect(firmwareReport(data, "U1").straps[0]).toMatchObject({
    address: "0x76",
    conflicts: ["SCL_0x77"],
  });
  expect(firmwareReport(data.replace('pin="5"', 'pin="7"'), "U1").straps[0]?.address).toBeNull();
});
async function fixture(review = false) {
  const project = await tempProject("phase2");
  const services = mockServices([project]);
  const reg = createV2Registry({ compact: true });
  const factory = contextFactory(services, project);
  const invoke = (name: string, args: Record<string, unknown>) =>
    reg.invoke(name, args, async (ref) => ({
      ...(await factory({ def: reg.get(name)!, projectRef: ref })),
      accessMode: review ? "review" : "edit",
    }));
  return { project, services, invoke };
}
test("board_check locks intent, reports missing XML and persists lint", async () => {
  const { project, invoke } = await fixture();
  await writeFile(join(project.dir, "board.kicad_pcb"), pcb);
  await writeFile(
    join(project.dir, "board.intent.json"),
    JSON.stringify({
      source: "design",
      rules: [{ kind: "block", name: "controller", refs: ["U1"] }],
    }),
  );
  await expect(invoke("board_check", { expectedIntentSha256: "0".repeat(64) })).rejects.toThrow(
    "changed design intent",
  );
  const result = await invoke("board_check", { erc: false, lint: {} });
  expect(result.json).toMatchObject({ electricalRules: { status: "unverified" } });
  const saved = JSON.parse(await readFile(join(project.dir, "reports/drc.json"), "utf8"));
  expect(saved.lint.count).toBeGreaterThan(0);
});
test("KiCad interchange exports include hashed audit", async () => {
  const cli = await findKicadCli();
  if (!cli || parseInt(cli.version) < 10) return;
  const { project, services, invoke } = await fixture();
  services.kicad.resolveCli = async () => cli;
  await copyFile(
    join(import.meta.dir, "../../kicad/test/fixtures/mini-two-layer.kicad_pcb"),
    join(project.dir, "board.kicad_pcb"),
  );
  await expect(invoke("board_export", { target: "ipc2581", variant: "unknown" })).rejects.toThrow(
    "not declared",
  );
  for (const target of ["ipc2581", "odb"]) {
    const help = await runKicadCli(cli, ["pcb", "export", target, "--help"], { tolerateExit: true });
    if (help.exitCode !== 0 || !(help.stdout + help.stderr).includes("--check-zones")) {
      await expect(invoke("board_export", { target })).rejects.toThrow("Set KICAD_CLI");
      continue;
    }
    const r = await invoke("board_export", { target, dfmProfile: "jlcpcb-2layer-1oz" });
    const audit = JSON.parse(
      await readFile(join(project.dir, "exports", target, "audit.json"), "utf8"),
    );
    expect(audit.readiness.verdict).toBe("unverified");
    expect(r.json).toMatchObject({
      artifactHashes: audit.artifactHashes,
      readiness: audit.readiness,
    });
    expect(Object.keys(audit.artifactHashes)).toHaveLength(1);
  }
}, 30000);

test("keepouts permit own-pad exits only on the matching layer and net", () => {
  const base = pcb.slice(0, pcb.indexOf("(segment"));
  for (const [start, end, layer, net, blocked] of [
    ["10 10", "7 10", "F.Cu", "VCC", false],
    ["10 10", "7 10", "B.Cu", "VCC", true],
    ["10 10", "7 10", "F.Cu", "X", true],
    ["7 10", "15 10", "F.Cu", "VCC", true],
    ["10 10", "15 10", "F.Cu", "VCC", true],
  ] as const) {
    const text =
      base + `(segment (start ${start})(end ${end})(width 0.2)(layer "${layer}")(net "${net}")))`;
    const rev = captureDesignRevision({
      files: [{ path: "board.kicad_pcb", content: text }],
      kicadXmlNetlist: xml,
    });
    for (const kind of ["rf", "noCopper"] as const)
      expect(verifyRequirements(rev, [{ kind, ref: "U1", marginMm: 0.25 }]).status).toBe(
        blocked ? "blocked" : "passed",
      );
    const lint = layoutReview(snapshotFromKicadPcb(text), lintOptions.parse({ under: ["U1"] }));
    expect(lint.findings.some((f) => f.kind === "under-component")).toBe(blocked);
  }
});
test("opposite SMD pads on a mixed footprint leave the escape open", () => {
  const board = snapshotFromKicadPcb(pcb);
  board.components[1] = {
    ref: "J1",
    x: 10,
    y: 10,
    layer: "B.Cu",
    pads: [
      { pin: "1", x: 0, y: 0, width: 8, height: 8, net: "X" },
      { pin: "2", x: 20, y: 0, drill: 1, net: "Y" },
    ],
  };
  const check = () =>
    layoutReview(board, lintOptions.parse({ fanout: ["U1"] })).fanout.some((p) => p.pin === "1");
  expect(check()).toBe(true);
  board.components[1]!.pads![0]!.drill = 1;
  expect(check()).toBe(false);
});
test("multi-pad supply assignments must agree and impossible LDO cases block", () => {
  const multi = pcb.replace(
    '(pad "2"',
    '(pad "1" smd rect (at 1 0)(size 1 1)(net "VCC")) (pad "2"',
  );
  const revision = (content: string) =>
    captureDesignRevision({ files: [{ path: "board.kicad_pcb", content }], kicadXmlNetlist: xml });
  const rule = {
    kind: "ldo",
    ref: "U1",
    source: "fixture",
    inputPin: "1",
    outputPin: "2",
    inputV: 5,
    outputV: 3,
    amps: 0.1,
    ambientC: 20,
    thetaJA: 10,
    maxC: 100,
  } as const;
  expect(verifyRequirements(revision(multi), [rule]).status).toBe("passed");
  expect(
    verifyRequirements(revision(multi.replace('net "VCC"', 'net "OTHER"')), [rule]).status,
  ).toBe("unverified");
  expect(
    verifyRequirements(revision(multi), [
      { ...rule, inputV: 2 },
      { ...rule, outputPin: "1" },
    ]).checks.map((c) => c.status),
  ).toEqual(["blocked", "blocked"]);
});
test("assembly handles wrapped rotations and case-insensitive footprint fields", () => {
  expect(
    reconcileAssembly(
      "Ref,Value,MPN\nU1,IC,ABC",
      "Ref,Val,Side,Rot\nU1,IC,top,269.9999",
      pcb.replace("10 10 90", "10 10 -90").replace("MPN", "Mpn"),
    ).findings,
  ).toEqual([]);
});
test("review uses selected PCB intent even with another board.intent.json", async () => {
  const { project, invoke } = await fixture(true);
  project.externalKicad = { boardPcb: "sensor.kicad_pcb" };
  project.workspaceDir = join(project.dir, "..", "review");
  await writeFile(join(project.dir, "sensor.kicad_pcb"), pcb);
  await writeFile(join(project.dir, "board.intent.json"), "INVALID");
  await writeFile(
    join(project.dir, "sensor.intent.json"),
    JSON.stringify({
      source: "fixture",
      rules: [{ kind: "block", name: "controller", refs: ["U1"] }],
    }),
  );
  expect((await invoke("board_check", { erc: false })).json).toMatchObject({
    intent: { file: "board.intent.json" },
    electricalRules: { status: "unverified" },
  });
});
test("relative placement reaches the placement engine in all four modes", async () => {
  const { project, services, invoke } = await fixture();
  await writeFile(join(project.dir, "board.kicad_pcb"), pcb);
  const original = services.design.placeFootprints;
  const positions: unknown[] = [];
  services.design.placeFootprints = async (dir, moves, opts) => {
    positions.push(moves[0]?.position);
    expect(opts?.expectedSourceSha256).toHaveLength(64);
    return original(dir, moves, opts);
  };
  for (const plan of [
    { kind: "near", reference: "C1", anchor: "U1", offset: { x: 10, y: 5 } },
    { kind: "grid", refs: ["C1"], columns: 1, origin: { x: 20, y: 22 }, pitch: { x: 2, y: 2 } },
    { kind: "align", refs: ["C1"], axis: "x", anchor: "U1" },
    { kind: "decoupling", reference: "C1", anchor: "U1", pin: "1", ground: "GND" },
  ])
    await invoke("pcb_place", { relative: [plan] });
  expect(positions.slice(0, 3)).toEqual([
    { x: 20, y: 15 },
    { x: 20, y: 22 },
    { x: 10, y: 30 },
  ]);
  expect(positions[3]).toMatchObject({ x: expect.any(Number), y: expect.any(Number) });
});
test("part evidence enforces review and offline mode", async () => {
  const { invoke } = await fixture(true);
  await expect(invoke("part_describe", { lcsc: "C123" })).rejects.toMatchObject({
    code: "precondition",
  });
  const old = process.env.FABDESK_OFFLINE;
  try {
    process.env.FABDESK_OFFLINE = "1";
    const result = await (await fixture()).invoke("part_describe", { lcsc: "C123" });
    expect(result.json).toMatchObject({ availability: { status: "offline", stock: null } });
  } finally {
    if (old === undefined) delete process.env.FABDESK_OFFLINE;
    else process.env.FABDESK_OFFLINE = old;
  }
});

test("firmware inspection matches custom symbols by value and packaged symbols by ID", async () => {
  const { project, services, invoke } = await fixture();
  const uuid = "00000000-0000-0000-0000-000000000001";
  await writeFile(
    join(project.dir, "board.kicad_sch"),
    `(kicad_sch (version 20250114) (generator "eeschema") (uuid "${uuid}") (paper "A4") (lib_symbols))`,
  );
  await writeFile(join(project.dir, "board.kicad_pro"), "{}");
  services.kicad.inspectSchematicHierarchy = inspectSchematicHierarchy;
  const data = `<export><design><sheet number="1" name="/" tstamps="/"/></design><components><comp ref="U1"><value>MCU</value></comp><comp ref="U2"><libsource lib="Custom" part="Generic"/><value>BME280</value></comp><comp ref="U3"><libsource lib="Sensor" part="BME280_LGA8"/></comp></components><nets><net name="SCL_0x77"><node ref="U1" pin="C4"/><node ref="U2" pin="4"/></net><net name="low"><node ref="U2" pin="1"/><node ref="U2" pin="5"/></net><net name="high"><node ref="U2" pin="2"/><node ref="U2" pin="6"/></net></nets></export>`;
  services.kicad.resolveCli = async () => ({
    path: process.execPath,
    version: "10.99.0",
    trace: async ({ command }) => {
      await writeFile(command[command.indexOf("-o") + 1]!, data);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const result = await invoke("schematic_inspect", { firmwareMcu: "U1" });
  expect(result.json).toMatchObject({
    firmware: {
      straps: [
        { ref: "U2", address: "0x76", conflicts: ["SCL_0x77"] },
        { ref: "U3", address: null },
      ],
    },
  });
});
test("CAM audits the selected assembly variant even on malformed BOM input", async () => {
  const { project, services, invoke } = await fixture();
  await copyFile(
    join(import.meta.dir, "../../kicad/test/fixtures/mini-two-layer.kicad_pcb"),
    join(project.dir, "board.kicad_pcb"),
  );
  await writeFile(join(project.dir, "board.kicad_sch"), "(kicad_sch)");
  await writeFile(
    join(project.dir, "board.kicad_pro"),
    JSON.stringify({ schematic: { variants: [{ name: "demo" }] } }),
  );
  let malformed = false;
  const variants: string[] = [];
  services.kicad.resolveCli = async () => ({
    path: process.execPath,
    version: "10.99.0",
    trace: async ({ command }) => {
      const output = command[command.indexOf("--output") + 1]!;
      if (command.includes("bom") || command.includes("pos")) {
        variants.push(command[command.indexOf("--variant") + 1]!);
        await writeFile(
          output,
          command.includes("bom")
            ? malformed
              ? "bad header"
              : "Designators,Value\nU1,IC"
            : "Ref,Val,Rot,Side\nU1,IC,0,top",
        );
      } else
        await writeFile(join(output, command.includes("drill") ? "x.drl" : "x.gbr"), "fixture");
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  for (malformed of [false, true]) {
    const r = await invoke("board_export", {
      target: "cam",
      variant: "demo",
      verifyGerbers: false,
    });
    const audit = JSON.parse(await readFile(join(project.dir, "exports/cam/audit.json"), "utf8"));
    expect(audit.variant).toBe("demo");
    expect(audit.assembly).toMatchObject(
      malformed ? { status: "unavailable" } : { bomRefs: 1, cplRefs: 1 },
    );
    expect(r.json).toMatchObject({ assembly: audit.assembly });
  }
  expect(variants).toEqual(["demo", "demo", "demo", "demo"]);
});

function samplePdf(text: string) {
  const content = text ? "BT /F1 12 Tf 20 100 Td (" + text + ") Tj ET" : "";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " + content.length + " >>\nstream\n" + content + "\nendstream",
  ];
  let pdf = "%PDF-1.4\n",
    xref = "xref\n0 6\n0000000000 65535 f \n";
  objects.forEach((body, i) => {
    xref += String(pdf.length).padStart(10, "0") + " 00000 n \n";
    pdf += i + 1 + " 0 obj\n" + body + "\nendobj\n";
  });
  return pdf + xref + "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + pdf.length + "\n%%EOF\n";
}
test.skipIf(!Bun.which("pdftotext"))(
  "part_describe cites PDF text and reports corrupt or empty pages",
  async () => {
    const { project, invoke } = await fixture();
    const file = join(project.dir, "spec.pdf");
    const read = () =>
      invoke("part_describe", {
        datasheet: {
          path: "spec.pdf",
          page: 1,
          quotes: [
            { rating: "max", quote: "Maximum 5 V" },
            { rating: "min", quote: "Minimum 2 V" },
          ],
        },
      });
    await writeFile(file, samplePdf("Maximum 5 V"));
    expect((await read()).json).toMatchObject({
      electrical: { citations: [{ quotePresent: true }, { quotePresent: false }] },
    });
    await writeFile(file, samplePdf(""));
    await expect(read()).rejects.toMatchObject({ code: "precondition" });
    await writeFile(file, "%PDF-broken");
    await expect(read()).rejects.toMatchObject({ code: "invalid_args" });
  },
);

test("schematic_edit forwards native primitives and guards connectivity-only modes without a bridge", async () => {
  const { invoke, project } = await fixture();
  await writeFile(join(project.dir, "board.kicad_sch"), "(kicad_sch (version 20231120))");
  const position = { x: 25.4, y: 25.4 },
    size = { x: 12.7, y: 12.7 };
  const args = {
    buses: [{ start: position, end: { x: 50.8, y: 25.4 } }],
    busEntries: [{ position, size }],
    sheets: [{ name: "aux", filename: "aux.kicad_sch", position, size }],
    hierarchicalLabels: [{ text: "CLK", position }],
  };
  const result = await invoke("schematic_edit", args);
  expect(result.json).toMatchObject({
    created: { buses: 1, busEntries: 1, sheets: 1, hierarchicalLabels: 1 },
  });
  expect(result.text).toContain("1 buses, 1 bus entries, 1 sheets, 1 hierarchical labels");
  await expect(invoke("schematic_edit", { cleanup: true, ...args })).rejects.toMatchObject({
    code: "invalid_args",
  });
  await expect(
    invoke("schematic_edit", {
      moveConnected: true,
      symbolUpdates: [{ reference: "U1", position, value: "other" }],
    }),
  ).rejects.toMatchObject({ code: "invalid_args" });
});
