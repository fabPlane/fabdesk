import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectSchematicHierarchy, runDrc, runErc, type KicadCli } from "@fabdesk/kicad";
import { inspectProjectBoardSources } from "./assembly";
import type { ToolContext } from "./registry";
import { verify_drc } from "./tools/core";
import { verify_erc } from "./tools/verify";
import { prepareProjectShare } from "./project-share";

const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});
const rasterize = async () => ({ png: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) });
const options = { checkEvidenceVersion: 1 as const };
const current = (findingCount: number) => ({ state: "current" as const, findingCount });
const unverified = { state: "unverified" } as const;
const stale = { state: "stale" } as const;

// Exercise the real receipt writers and KiCad JSON normalizers. Substitute only
// CLI output and the geometry query, so these tests need no native installation.
async function fixture() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "check-share-")));
  roots.push(dir);
  const project = { dir, id: "local", name: "Controller" };
  const file = (path: string) => join(dir, path);
  const put = (path: string, data: string) => writeFile(file(path), data);
  await mkdir(file("reports"));
  await mkdir(file("renders"));
  await put("board.kicad_pcb", "(kicad_pcb (version 20240108))");
  await put("board.kicad_pro", "{}");
  await put("fabdesk.json", '{"secret":"local credential"}');
  await put("board.kicad_sch", '(kicad_sch (uuid "root-id") (sheet (uuid "sub") (property "Sheetfile" "private.kicad_sch")))');
  await put("private.kicad_sch", '(kicad_sch (uuid "child-id") (symbol (lib_id "private:part")))');
  const error = { severity: "error", description: "/private/secret", items: [{ net: "secret net" }] };
  const raw = { included_severities: ["error", "warning", "exclusion"] };
  const drc = { ...raw, source: "board.kicad_pcb", violations: [error], unconnected_items: [error], schematic_parity: [{ severity: "warning" }] };
  const erc = { ...raw, source: "board.kicad_sch", sheets: [{ violations: [] as typeof error[] }, { violations: [error] }] };
  const cli: KicadCli = {
    path: process.execPath, version: "10.0.4",
    trace: async ({ command }) => {
      await writeFile(command[command.indexOf("-o") + 1]!, command.includes("netlist")
        ? '<export><sheet number="1"/><sheet number="2"/><comp ref="R1"></comp></export>'
        : JSON.stringify(command.includes("drc") ? drc : erc));
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  };
  const ctx = {
    requireProject: () => project, signal: new AbortController().signal, progress() {},
    services: { design: { query: async () => [] }, kicad: { resolveCli: async () => cli, inspectSchematicHierarchy, runDrc, runErc } },
  } as unknown as ToolContext;
  const measure = async (parity = true) => {
    await verify_drc.handler({ limit: 1, responseMode: "summary", severity: "all", schematicParity: parity, refillZones: false }, ctx);
    await verify_erc.handler({ limit: 1, severity: "all" }, ctx);
  };
  await measure();
  const snapshot = () => prepareProjectShare(project, rasterize, options);
  const evidence = async () => (await snapshot()).boards[0]!.checks.evidence!;
  return { ctx, file, put, project, measure, drc, erc, snapshot, evidence };
}

test("the gated snapshot contains only public counts from both canonical receipts", async () => {
  const { project, snapshot, evidence, measure, erc } = await fixture();
  const saved = await snapshot();
  expect(saved.boards[0]!.checks).toEqual({
    state: "unverified", findingCount: null, evidence: { version: 1, drc: current(3), erc: current(1) },
  });
  expect(JSON.stringify(saved)).not.toMatch(/secret|private|credential|\.kicad_|[a-f0-9]{64}|reports|measurement|\.json|\//);
  expect((await prepareProjectShare(project, rasterize)).boards[0]!.checks).toEqual({ state: "source-unchanged", findingCount: 3 });
  erc.sheets[1]!.violations = [];
  await measure();
  expect((await evidence()).erc).toEqual(current(0));
});

test("a changed board, nested sheet and project rules invalidate their respective reports until remeasured", async () => {
  const { file, evidence, measure, drc } = await fixture();
  await appendFile(file("board.kicad_pcb"), "\n");
  expect(await evidence()).toMatchObject({ drc: stale, erc: current(1) });
  await measure();
  expect((await evidence()).drc).toEqual(current(3));
  await appendFile(file("private.kicad_sch"), "\n");
  expect(await evidence()).toMatchObject({ drc: stale, erc: stale });
  drc.schematic_parity = [];
  await measure(false);
  await appendFile(file("private.kicad_sch"), "\n");
  expect(await evidence()).toMatchObject({ drc: current(2), erc: stale });
  await appendFile(file("board.kicad_dru"), "\n");
  expect(await evidence()).toMatchObject({ drc: stale, erc: stale });
  await measure(false);
  expect(await evidence()).toMatchObject({ drc: current(2), erc: current(1) });
});

test("missing ERC, wrong source, partial measurements and contradictory counts never inherit a current result", async () => {
  const { file, put, evidence } = await fixture();
  const path = "reports/erc.json";
  const erc = await Bun.file(file(path)).json();
  await rm(file(path));
  expect(await evidence()).toMatchObject({ drc: current(3), erc: { state: "missing" } });
  const m = erc.measurement;
  for (const change of [
    { evidenceLevel: "missing" }, { source: "other" }, { scope: "root only" },
    { applicability: false }, { revisionStable: undefined },
    { hierarchy: { ...m.hierarchy, complete: false } },
    { hierarchy: { ...m.hierarchy, sheets: m.hierarchy.sheets.slice(1) } },
    { hierarchy: { ...m.hierarchy, counts: { ...m.hierarchy.counts, components: 0 } } },
  ]) {
    await put(path, JSON.stringify({ ...erc, measurement: { ...m, ...change } }));
    expect((await evidence()).erc).toEqual(unverified);
  }
  for (const change of [{ revisionStable: false }, { currentRevision: "a".repeat(64) }]) {
    await put(path, JSON.stringify({ ...erc, measurement: { ...m, ...change } }));
    expect((await evidence()).erc).toEqual(stale);
  }
  for (const kind of ["drc", "erc"] as const) {
    const path = `reports/${kind}.json`;
    const report = kind === "erc" ? erc : await Bun.file(file(path)).json();
    const deps = report.projectDependencies;
    for (const change of [
      { counts: { ...report.counts, errors: -1 } }, { counts: { ...report.counts, errors: 0 } },
      { counts: { ...report.counts, warnings: 0.5 } }, { violations: [null] },
      { raw: { ...report.raw, source: "other" } }, { raw: { ...report.raw, included_severities: ["error"] } },
      { projectDependencies: undefined }, { projectDependencies: { revision: deps.revision } },
      { projectDependencies: { ...deps, files: [] } },
      { projectDependencies: { ...deps, unresolved: ["private"] } },
      { boardSource: { projectId: "other", sourceId: "main", manifestSha256: "a".repeat(64) } },
    ]) {
      await put(path, JSON.stringify({ ...report, ...change }));
      expect((await evidence())[kind]).toEqual(unverified);
    }
    await put(path, "{");
    expect((await evidence())[kind]).toEqual(unverified);
  }
});

test("only a DRC receipt for the exact assembly declaration is usable", async () => {
  const { ctx, put, project, file, evidence, drc } = await fixture();
  const manifest = JSON.stringify({
    contract: "fabplane.assembly.v1",
    sources: [{ id: "control", name: "Controller", location: "project", directory: "." }],
    instances: [{ id: "unit", name: "Unit", sourceId: "control" }],
  });
  await put("fabplane.assembly.json", manifest);
  expect(await evidence()).toMatchObject({ drc: unverified, erc: { state: "unavailable" } });
  const scope = await inspectProjectBoardSources(project);
  drc.schematic_parity = [];
  await verify_drc.handler({
    expectedSourceSha256: scope.sources[0]!.pcbSha256!, schematicParity: false,
    severity: "all", refillZones: false, limit: 1, responseMode: "summary",
  }, { ...ctx, board: { sourceId: "control", manifestSha256: scope.manifestSha256! } });
  expect((await evidence()).drc).toEqual(current(2));
  const path = "reports/drc.json";
  const report = await Bun.file(file(path)).json();
  for (const change of [{ sourceId: "other" }, { projectId: "other" }, { manifestSha256: "a".repeat(64) }]) {
    await put(path, JSON.stringify({ ...report, boardSource: { ...report.boardSource, ...change } }));
    expect((await evidence()).drc).toEqual(unverified);
  }
});

test("schematic-only evidence requires a complete hierarchy and all local dependencies", async () => {
  const { file, evidence, put } = await fixture();
  await rm(file("board.kicad_pcb"));
  expect(await evidence()).toMatchObject({ drc: { state: "unavailable" }, erc: current(1) });
  await rm(file("private.kicad_sch"));
  expect((await evidence()).erc).toEqual(unverified);
  await put("fabdesk.json", "{");
  expect((await evidence()).erc).toEqual({ state: "unavailable" });
});

test("an unresolved model input cannot qualify even when the snapshots match", async () => {
  const { measure, evidence, put } = await fixture();
  await put("board.kicad_pcb", '(kicad_pcb (footprint "Parts:X" (model "${KIPRJMOD}/missing.step")))');
  await measure();
  expect(await evidence()).toMatchObject({ drc: unverified, erc: unverified });
});

for (const path of ["board.kicad_pcb", "private.kicad_sch", "board.kicad_dru", "reports/drc.json", "reports/erc.json"]) {
  test(`capture rejects concurrent edits to ${path}`, async () => {
    const { project, file, put } = await fixture();
    await put("renders/pcb.svg", '<svg viewBox="0 0 5 5"/>');
    await expect(prepareProjectShare(project, async () => {
      await appendFile(file(path), "\n");
      return rasterize();
    }, options)).rejects.toThrow(/changed/);
  });
}
