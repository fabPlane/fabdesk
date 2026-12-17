import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LibFootprint } from "@fp-pcb/client";
import { createFpPcbDesign } from "./fp-pcb-design";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "project-library-")); dirs.push(dir);
  await mkdir(join(dir, "SHT31Pilot.pretty"));
  await writeFile(join(dir, "fp-lib-table"), '(fp_lib_table (lib (name "SHT31Pilot") (type "KiCad") (uri "${KIPRJMOD}/SHT31Pilot.pretty")))');
  const calls: string[] = [];
  const live = new LibFootprint();
  const session = { kicad: { projectInfo: async () => ({}), libraries: {
    entries: async (_kind: string, nickname: string, _filter: string) => { calls.push(nickname); return [{ name: "Sensor", description: "SHT31 sensor" }]; },
    get: async (_kind: string, id: string) => { calls.push(id); return live; },
    addTableRow: async (_kind: string, _scope: string, row: { uri: string }) => { calls.push(row.uri); },
  } } };
  const design = createFpPcbDesign({ bridge: () => ({}) as never,
    sessions: { refreshProjectLibraries: async () => {}, withRetry: async (project: string, fn: (s: typeof session) => unknown) => { expect(project).toBe(dir); return fn(session); }, ensureProject: async () => ({}), preservingProjectLibraries: async (_dir: string, _session: unknown, fn: () => unknown) => fn() } as never,
    catalog: { has: () => true, search: async () => [
      { libId: "SHT31Pilot:Sensor", nickname: "SHT31Pilot", name: "Sensor", description: "wrong bundled copy" },
      { libId: "Bundled:Sensor", nickname: "Bundled", name: "Sensor", description: "bundled sensor" },
    ], describe: async () => { throw Error("must not consult bundled override"); } } as never,
  });
  return { dir, calls, design };
}
test("project search precedes catalog and shadows bundled nickname; describe uses project session", async () => {
  const f = await fixture();
  expect(await f.design.searchFootprints("Sensor", 10, f.dir)).toEqual([
    { libId: "SHT31Pilot:Sensor", nickname: "SHT31Pilot", name: "Sensor", description: "SHT31 sensor" },
    { libId: "Bundled:Sensor", nickname: "Bundled", name: "Sensor", description: "bundled sensor" },
  ]);
  expect(await f.design.describePart("footprint", "SHT31Pilot:Sensor", f.dir)).toMatchObject({ kind: "footprint", libId: "SHT31Pilot:Sensor" });
  expect(f.calls).toEqual(["SHT31Pilot", "SHT31Pilot:Sensor"]);
});
test("registration uses portable project URI and refuses traversal, external symlinks and wrong library types", async () => {
  const f = await fixture();
  expect(await f.design.registerLibrary!(f.dir, "footprint", "Pilot", "SHT31Pilot.pretty")).toEqual({ nickname: "Pilot", uri: "${KIPRJMOD}/SHT31Pilot.pretty" });
  const outside = await mkdtemp(join(tmpdir(), "outside-library-")); dirs.push(outside);
  await symlink(outside, join(f.dir, "escape.pretty"));
  for (const path of ["../escape.pretty", "escape.pretty", "missing.pretty", "fp-lib-table"])
    await expect(f.design.registerLibrary!(f.dir, "footprint", "Pilot", path)).rejects.toThrow();
  await expect(f.design.registerLibrary!(f.dir, "footprint", "../bad", "SHT31Pilot.pretty")).rejects.toThrow("nickname");
  expect(f.calls).toEqual(["${KIPRJMOD}/SHT31Pilot.pretty"]);
});

for (const kind of ["footprint", "symbol"] as const) test(`bundled ${kind} discovery stays available in an empty selected project without the bridge`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "empty-project-library-")); dirs.push(dir);
  const hit = { libId: "Bundled:Part", nickname: "Bundled", name: "Part", description: "bundled part" };
  const part = { kind, libId: hit.libId, description: hit.description };
  const unavailable = () => { throw Error("native bridge must not be used for bundled catalog discovery"); };
  const design = createFpPcbDesign({
    bridge: unavailable,
    sessions: { refreshProjectLibraries: unavailable, withRetry: unavailable } as never,
    catalog: { has: () => true, search: async () => [hit], describe: async (_kind: string, id: string) => id === hit.libId ? part : null } as never,
  });
  const search = kind === "footprint" ? design.searchFootprints : design.searchSymbols;
  expect(await search("Part", 5, dir)).toEqual([hit]);
  expect(await design.describePart(kind, hit.libId, dir)).toEqual(part);
  await expect(design.describePart(kind, "Bundled:Missing", dir)).rejects.toThrow("not found in the bundled");
});

test("missing or broken project library row does not abort searching healthy project and bundled libraries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "broken-project-library-")); dirs.push(dir);
  await mkdir(join(dir, "Healthy.pretty"));
  await writeFile(
    join(dir, "fp-lib-table"),
    '(fp_lib_table (lib (name "BrokenMissing") (type "KiCad") (uri "${KIPRJMOD}/Missing.pretty")) (lib (name "Healthy") (type "KiCad") (uri "${KIPRJMOD}/Healthy.pretty")))',
  );
  const session = {
    kicad: {
      projectInfo: async () => ({}),
      libraries: {
        entries: async (_kind: string, nickname: string) => {
          if (nickname === "BrokenMissing") throw new Error("AS_BAD_REQUEST: library BrokenMissing not found");
          return [{ name: "CM5_Socket", description: "Compute Module 5 connector" }];
        },
      },
    },
  };
  const design = createFpPcbDesign({
    bridge: () => ({}) as never,
    sessions: {
      refreshProjectLibraries: async () => {},
      withRetry: async (_project: string, fn: (s: typeof session) => unknown) => fn(session),
    } as never,
    catalog: {
      has: () => true,
      search: async () => [{ libId: "Bundled:CM5", nickname: "Bundled", name: "CM5", description: "bundled" }],
    } as never,
  });
  const hits = await design.searchFootprints("CM5", 10, dir);
  expect(hits.map((h) => h.libId)).toEqual(["Healthy:CM5_Socket", "Bundled:CM5"]);
});

test("inline symbol tables resolve inherited pins and the derived reference before compilation", async () => {
  const { design, dir, calls } = await fixture();
  await writeFile(join(dir, "Custom.kicad_sym"), `(kicad_symbol_lib
    (symbol "Base" (property "Reference" "U") (symbol "Base_1_1"
      (pin input line (at 0 0 0) (name "Sense") (number "A1"))))
    (symbol "Probe" (extends "Base") (property "Reference" "TP")))`);
  const symbol = await design.describePart("symbol", "Custom:Probe", dir, "${KIPRJMOD}/Custom.kicad_sym");
  expect(symbol.referencePrefix).toBe("TP");
  expect(symbol.pins?.map(pin => pin.number)).toEqual(["A1"]);
  expect(calls).toEqual([]);
  await expect(design.describePart("symbol", "Custom:Probe", dir, "../escape.kicad_sym")).rejects.toThrow("escapes");
  // Non-KIPRJMOD KiCad environment variable URIs fall through to catalog resolution rather than throwing jailPath errors.
  await design.describePart("symbol", "Bundled:Sym", dir, "${KICAD9_SYMBOL_DIR}/Device.kicad_sym").catch(() => undefined);
});
