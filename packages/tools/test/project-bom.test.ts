import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRegistry, makeContext, type ToolContext } from "../src";
import { readProjectBom, type ProjectBomExtractResult } from "../src/project-bom";
import { DEMO_NETLIST, mockServices, tempProject } from "./mock-services";
const header = "Reference,Value,Footprint,MPN,Manufacturer,QUANTITY,DNP,EXCLUDE_FROM_BOM,EXCLUDE_FROM_BOARD\n";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
async function fixture(assembly = false) {
  const project = await tempProject("project-bom"), services = mockServices([project]);
  const ctx = makeContext({ services, project });
  if (assembly) {
    for (const id of ["io", "unused"]) {
      await mkdir(join(project.dir, "boards", id), { recursive: true });
      await writeFile(join(project.dir, "boards", id, "board.kicad_pcb"), `PCB ${id}`);
      await writeFile(join(project.dir, "boards", id, "board.kicad_sch"), `SCH ${id}`);
    }
    await writeFile(join(project.dir, "fabplane.assembly.json"), JSON.stringify({ contract: "fabplane.assembly.v1", sources: [{ id: "io", name: "I/O", location: "project", directory: "boards/io" }, { id: "unused", name: "Unused", location: "project", directory: "boards/unused" }, { id: "missing", name: "Missing", location: "unresolved", provenance: { repository: "https://example.com/board", path: "missing" } }], instances: [{ id: "left", sourceId: "io", name: "Left" }, { id: "right", sourceId: "io", name: "Right" }, { id: "unknown", sourceId: "missing", name: "Unknown" }], connections: [] }));
  }
  services.kicad.exportOwnedSchematicBom = async (_cli, options) => {
    const text = await readFile(join(options.projectDir, "board.kicad_sch"), "utf8");
    return { sourceRevision: digest(text), sourceFiles: [{ path: "board.kicad_sch", sha256: digest(text) }], csv: header + "R1,1k,Resistor:R,,,1,,,\nR2,10k,Resistor:R,,,1,yes,,\n" };
  };
  return { project, services, ctx, invoke: (name: string, args = {}) => createRegistry().invoke(name, args, () => ctx) };
}
test("assembly quantities use explicit instances, ignore undeclared root netlists and disclose missing/unused sources", async () => {
  const { ctx, project } = await fixture(true);
  const before = await readFile(join(project.dir, "boards/io/board.kicad_sch"), "utf8");
  const result = await readProjectBom(ctx);
  expect(result.lines).toEqual([expect.objectContaining({ refs: ["left:R1", "right:R1"], qty: 2 })]);
  expect(result.coverage.map(source => [source.status, source.multiplier, source.componentCount])).toEqual([["native-schematic", 2, 1], ["unused", 0, 0], ["unavailable", 1, 0]]);
  expect(result.complete).toBe(false);
  expect(result.coverage[0]?.sourceFiles).toEqual([{ path: "boards/io/board.kicad_sch", sha256: digest(before) }]);
  expect(result.coverage[1]?.sourceFiles).toBeUndefined();
  expect(result.inputs.some(input => input.path === "circuit.netlist.json")).toBe(false);
  expect(await readFile(join(project.dir, "boards/io/board.kicad_sch"), "utf8")).toBe(before);
});
test("native schematic takes precedence over netlist; hardware is counted once", async () => {
  const { ctx, project } = await fixture();
  await writeFile(join(project.dir, "board.kicad_sch"), "native");
  await writeFile(join(project.dir, "project.parts.json"), JSON.stringify({ schema: 1, parts: [{ id: "h1", ref: "H1", kind: "fastener", name: "Screw", qty: 8 }] }));
  const result = await readProjectBom(ctx);
  expect(result.complete).toBe(true); expect(result.lines.map(line => [line.refs, line.qty])).toEqual([[["R1"], 1], [["H1"], 8]]);
  expect(result.inputs.some(input => input.path === "circuit.netlist.json")).toBe(false);
});
test("netlist-only export requires reviewed partial coverage and refuses a stale displayed revision", async () => {
  const { ctx, project, invoke } = await fixture(); const snapshot = await readProjectBom(ctx);
  expect(snapshot.coverage[0]?.status).toBe("saved-netlist"); expect(snapshot.complete).toBe(false);
  await expect(invoke("export_bom")).rejects.toThrow("coverage");
  await invoke("export_bom", { expectedRevision: snapshot.revision, allowPartial: true });
  expect(await readFile(join(project.dir, "exports/bom.csv"), "utf8")).toContain("pcb,pcb,R1,1k,1");
  expect(JSON.parse(await readFile(join(project.dir, "exports/bom.coverage.json"), "utf8")).revision).toBe(snapshot.revision);
  await writeFile(join(project.dir, "circuit.netlist.json"), JSON.stringify({ ...DEMO_NETLIST, netlist: { ...DEMO_NETLIST.netlist, components: [] } }));
  await expect(invoke("export_bom", { expectedRevision: snapshot.revision, allowPartial: true })).rejects.toThrow("changed");
});
test("changed native inputs during collection reject the mixed snapshot, and aliases never provide parts", async () => {
  const { ctx, project, services } = await fixture();
  await writeFile(join(project.dir, "board.kicad_sch"), "native");
  const delegate = services.kicad.exportOwnedSchematicBom;
  services.kicad.exportOwnedSchematicBom = async (...args) => { const result = await delegate(...args); await writeFile(join(project.dir, "board.kicad_sch"), "changed"); return result; };
  await expect(readProjectBom(ctx)).rejects.toThrow("changed");
  await symlink(join(project.dir, "circuit.netlist.json"), join(project.dir, "project.parts.json"));
  await expect(readProjectBom(ctx)).rejects.toThrow();
});
test("native export failure stays explicit and never falls back to an old design netlist", async () => {
  const { ctx, project, services } = await fixture();
  await writeFile(join(project.dir, "board.kicad_sch"), "native");
  services.kicad.exportOwnedSchematicBom = async () => { throw new Error("native CLI unavailable"); };
  const result = await readProjectBom(ctx);
  expect(result.lines).toEqual([]); expect(result.coverage[0]?.status).toBe("failed"); expect(result.coverage[0]?.reason).toContain("unavailable"); expect(result.complete).toBe(false);
  await expect(readProjectBom({ ...ctx, board: { sourceId: "io", manifestSha256: "a".repeat(64) } } as ToolContext)).rejects.toThrow("project scope");
});


test("declared schematic-only boards contribute parts before a PCB is created", async () => {
  const { ctx, project } = await fixture(true);
  const path = join(project.dir, "boards/io/board.kicad_pcb");
  await rm(path);
  const before = await readFile(join(project.dir, "boards/io/board.kicad_sch"), "utf8");
  const result = await readProjectBom(ctx);
  expect(result.lines).toEqual([expect.objectContaining({ refs: ["left:R1", "right:R1"], qty: 2 })]);
  expect(result.coverage[0]).toMatchObject({ status: "native-schematic", multiplier: 2, componentCount: 1 });
  expect(result.absentInputs).toContain("boards/io/board.kicad_pcb");
  expect(await readFile(join(project.dir, "boards/io/board.kicad_sch"), "utf8")).toBe(before);
  expect(await Bun.file(path).exists()).toBe(false);
});

test("a schematic-only source alias is refused without using its saved netlist", async () => {
  const { ctx, project } = await fixture(true);
  await rm(join(project.dir, "boards/io/board.kicad_pcb"));
  await rm(join(project.dir, "boards/io/board.kicad_sch"));
  await symlink(join(project.dir, "boards/unused/board.kicad_sch"), join(project.dir, "boards/io/board.kicad_sch"));
  await writeFile(join(project.dir, "boards/io/circuit.netlist.json"), JSON.stringify(DEMO_NETLIST));
  const result = await readProjectBom(ctx);
  expect(result.lines).toEqual([]);
  expect(result.coverage[0]?.status).toBe("failed");
  expect(result.inputs.some(input => input.path === "boards/io/circuit.netlist.json")).toBe(false);
});

test("bom_read audits fitted identities only, preserving grouped lines, revision and files", async () => {
  const { project, services, invoke } = await fixture();
  const schematic = join(project.dir, "board.kicad_sch");
  await writeFile(schematic, "native");
  services.kicad.resolveCli = async () => ({ path: "/mock/kicad-cli", version: "9.0.0" });
  services.kicad.exportOwnedSchematicBom = async () => ({
    sourceRevision: digest("native"),
    sourceFiles: [{ path: "board.kicad_sch", sha256: digest("native") }],
    csv: header + [
      "R1,1k,R,ABC,Maker,1,,,",
      "R2,2k,R,abc,Maker,1,,,",
      "R3,3k,R,ABC,maker,1,,,",
      "R4,4k,R,ABC,,1,,,",
      "R5,5k,R,ABC,Maker,1,,,",
      "R6,5k,R,abc,Maker,1,,,",
      "R7,7k,R,ALT,Maker,1,,,",
      "R8,8k,R,ABC,Maker,1,yes,,",
      "R9,9k,R,ABC,Maker,1,,yes,",
    ].join("\n"),
  });
  const files = async () => Promise.all((await readdir(project.dir)).sort().map(async name =>
    [name, await readFile(join(project.dir, name), "utf8")]));
  const before = await files();
  const plain = (await invoke("bom_read")).json as ProjectBomExtractResult;
  expect(plain).not.toHaveProperty("audit");
  expect(plain.excluded).toEqual({ count: 2 });
  expect(plain.lines[4]?.refs).toEqual(["R5", "R6"]);
  const primary = { manufacturer: " Maker ", mpn: " ABC ", source: " AVL 4 " };
  const alternate = { manufacturer: "Maker", mpn: "ALT", source: "ECO 7" };
  const run = async (approvedParts: unknown[]) => (await invoke("bom_read", { approvedParts })).json as ProjectBomExtractResult;
  expect((await run([])).audit?.results[0]?.status).toBe("unapproved");
  const result = await run([primary]);
  expect(result.revision).toBe(plain.revision);
  expect(result.coverage).toEqual(plain.coverage);
  expect(result.lines).toEqual(plain.lines);
  expect(result.excluded.items?.map(item => [item.ref, item.reasons])).toEqual([
    ["R8", ["dnp"]], ["R9", ["exclude_from_bom"]],
  ]);
  expect(result.audit).toEqual({
    scope: "caller-supplied-list",
    exclusionCoverage: "reported",
    results: [
      { lineIndex: 0, status: "approved", sources: ["AVL 4"] },
      { lineIndex: 1, status: "unapproved" },
      { lineIndex: 2, status: "unapproved" },
      { lineIndex: 3, status: "unknown", reason: "missing-identity" },
      { lineIndex: 4, status: "unknown", reason: "ambiguous-identity" },
      { lineIndex: 5, status: "unapproved" },
    ],
  });
  const explicit = await run([{ ...primary, alternates: [{ ...alternate, approved: true }] }]);
  expect(explicit.audit?.results[5]).toEqual({ lineIndex: 5, status: "approved", sources: ["ECO 7"] });
  await expect(run([{ ...primary, source: " " }])).rejects.toThrow("invalid arguments");
  for (const entry of [alternate, { ...alternate, approved: false }]) {
    await expect(run([{ ...primary, alternates: [entry] }])).rejects.toThrow("invalid arguments");
  }
  expect(await files()).toEqual(before);
});

test("bom_read keeps netlist coverage partial and conflicting identity fields unknown", async () => {
  const { project, invoke } = await fixture();
  const component = DEMO_NETLIST.netlist.components[0]!;
  await writeFile(join(project.dir, "circuit.netlist.json"), JSON.stringify({
    ...DEMO_NETLIST,
    netlist: { ...DEMO_NETLIST.netlist, components: [
      { ...component, ref: "R2", fields: { DNP: "yes" } },
      { ...component, fields: { Manufacturer: "Maker", MPN: "ABC", "Part Number": "XYZ" } },
    ] },
  }));
  const result = (await invoke("bom_read", {
    approvedParts: [{ manufacturer: "Maker", mpn: "ABC", source: "AVL" }],
  })).json as ProjectBomExtractResult;
  expect(result.complete).toBe(false);
  expect(result.coverage[0]?.status).toBe("saved-netlist");
  expect(result.excluded.items).toEqual([expect.objectContaining({ ref: "R2", reasons: ["dnp"] })]);
  expect(result.audit).toEqual({
    scope: "caller-supplied-list",
    exclusionCoverage: "unknown",
    results: [{ lineIndex: 0, status: "unknown", reason: "ambiguous-identity" }],
  });
});

test("bom_read checks every saved exclusion flag before matching a grouped line", async () => {
  const { project, invoke } = await fixture();
  const row = (ref: string, value: string, flags: Record<string, string>) => ({
    ...DEMO_NETLIST.netlist.components[0]!, ref, value,
    fields: { Manufacturer: "Maker", MPN: "ABC", ...flags },
  });
  await writeFile(join(project.dir, "circuit.netlist.json"), JSON.stringify({
    ...DEMO_NETLIST,
    netlist: { ...DEMO_NETLIST.netlist, components: [
      row("R1", "1k", {}),
      row("R2", "1k", { DNP: "no", exclude_from_bom: "yes" }),
      row("R3", "2k", { "Exclude From BOM": "false", DNP: "true" }),
      row("R4", "3k", { DNP: "no", exclude_from_bom: "maybe" }),
      row("R5", "4k", { in_bom: "unclear" }),
      row("R6", "5k", { DNP: "no", exclude_from_bom: "0", in_bom: "yes" }),
      row("R7", "6k", { exclude_from_bom: "yes", DNP: "no" }),
      row("R8", "7k", { exclude_from_board: "yes" }),
      row("R9", "8k", { in_bom: "dnp" }),
    ] },
  }));
  const plain = (await invoke("bom_read")).json as ProjectBomExtractResult;
  expect(plain.lines.map(line => line.refs)).toEqual([["R1", "R2"], ["R3"], ["R4"], ["R5"], ["R6"], ["R8"], ["R9"]]);
  expect(plain).not.toHaveProperty("audit");
  const output = await invoke("bom_read", {
    approvedParts: [{ manufacturer: "Maker", mpn: "ABC", source: "AVL" }],
  });
  expect(output.text).toContain("caller-supplied list");
  const result = output.json as ProjectBomExtractResult;
  expect(result.revision).toBe(plain.revision);
  expect(result.lines).toEqual(plain.lines);
  expect(result.excluded.items?.map(item => item.ref)).toEqual(["R7"]);
  expect(result.audit).toEqual({
    scope: "caller-supplied-list",
    exclusionCoverage: "unknown",
    results: [
      { lineIndex: 0, status: "unknown", reason: "exclusion-conflict" },
      { lineIndex: 1, status: "unknown", reason: "exclusion-conflict" },
      { lineIndex: 2, status: "unknown", reason: "exclusion-unknown" },
      { lineIndex: 3, status: "unknown", reason: "exclusion-unknown" },
      { lineIndex: 4, status: "approved", sources: ["AVL"] },
      { lineIndex: 5, status: "unknown", reason: "exclusion-conflict" },
      { lineIndex: 6, status: "unknown", reason: "exclusion-unknown" },
    ],
  });
});

test("bom_read distinguishes native source coverage from uncertain exclusion coverage", async () => {
  const { project, services, invoke } = await fixture();
  await writeFile(join(project.dir, "board.kicad_sch"), "native");
  services.kicad.resolveCli = async () => ({ path: "/mock/kicad-cli", version: "9.0.0" });
  services.kicad.exportOwnedSchematicBom = async () => ({
    sourceRevision: digest("native"),
    sourceFiles: [{ path: "board.kicad_sch", sha256: digest("native") }],
    csv: header.trimEnd() + ",in_bom\nR1,1k,R,ABC,Maker,1,,,,maybe\n",
  });
  const result = (await invoke("bom_read", { approvedParts: [] })).json as ProjectBomExtractResult;
  expect(result.complete).toBe(true);
  expect(result.audit?.exclusionCoverage).toBe("unknown");
  expect(result.audit?.results[0]).toEqual({ lineIndex: 0, status: "unknown", reason: "exclusion-unknown" });
});
