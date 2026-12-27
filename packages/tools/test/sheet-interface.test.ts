import { expect, test } from "bun:test";
import { join } from "node:path";
import { readFile, writeFile, rename, symlink, link, unlink } from "node:fs/promises";
import { captureDesignRevisionFromDirectory } from "@fabdesk/board-diff";
import { createV2Registry, makeContext } from "../src";
import { mockServices, tempProject } from "./mock-services";

const id = (n: number) => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");
const path = (n: number) => `/${id(1)}/${id(n)}/${id(5)}`;
const doc = (n: number, content: string, lib = "") => `(kicad_sch
 (version 20250114) (generator "eeschema") (uuid "${id(n)}") (paper "A4")
 (lib_symbols ${lib}) ${content})`;
const sheet = (n: number, file: string, body = "", x = 20) => `(sheet (at ${x} 20) (size 30 20)
 (stroke (width 0) (type default)) (fill (color 0 0 0 0))
 (uuid "${id(n)}")
 (property "Sheetname" "Channel" (at ${x} 19 0))
 (property "Sheetfile" "${file}.kicad_sch" (at ${x} 41 0))
 ${body})`;
const root = doc(1, sheet(2, "middle") + sheet(3, "middle", "", 80) + '(sheet_instances (path "/" (page "1")))');
const pin = `(pin "IN" input (at 20 25 180) (uuid "${id(7)}"))`;
const middle = doc(
  4,
  sheet(
    5,
    "leaf",
    pin +
      `
 (instances (project "board"
  (path "/${id(1)}/${id(2)}" (page "3"))
  (path "/${id(1)}/${id(3)}" (page "5"))))`,
  ),
);
const label = `(hierarchical_label "IN" (shape input) (at 30 40 180) (uuid "${id(8)}"))`;
const leaf = doc(
  6,
  `${label}
 (wire (pts (xy 30 40) (xy 40 40)) (stroke (width 0) (type default)) (uuid "${id(9)}"))
 (symbol (lib_id "Device:R") (at 40 43.81 0) (unit 1)
  (in_bom yes) (on_board yes) (uuid "${id(10)}")
  (property "Reference" "R99" (at 42 44 0))
  (property "Value" "10k" (at 42 46 0))
  (pin "1" (uuid "${id(11)}")) (pin "2" (uuid "${id(12)}"))
  (instances (project "board"
    (path "${path(2)}" (reference "R1") (unit 1))
    (path "${path(3)}" (reference "R2") (unit 1)))))`,
  `(symbol "Device:R" (in_bom yes) (on_board yes)
  (property "Reference" "R" (at 0 0 0))
  (property "Value" "R" (at 0 0 0))
  (symbol "R_1_1"
   (pin passive line (at 0 3.81 270) (length 1.27) (name "~") (number "1"))
   (pin passive line (at 0 -3.81 90) (length 1.27) (name "~") (number "2"))))`,
);

async function fixture() {
  const project = await tempProject();
  const reg = createV2Registry();
  const ctx = makeContext({ services: mockServices([project]), project, accessMode: "edit" });
  const file = (name: string) => join(project.dir, name + ".kicad_sch");
  const write = (name: string, s: string) => writeFile(file(name), s);
  await write("board", root);
  await write("middle", middle);
  await write("leaf", leaf);
  const inspect = async (symbolInstancePath = path(2), guards = {}) =>
    (await reg.invoke("schematic_inspect", { sheetInterface: { symbolInstancePath, ...guards } }, () => ctx))
      .json as Awaited<ReturnType<typeof import("../src/sheet-interface").inspectSheetInterface>>;
  return { project, inspect, file, write };
}

test("managed edit inspection resolves nested repeated sheets by full annotation path and preserves saved bytes", async () => {
  const { project, inspect, file } = await fixture();
  const before = await captureDesignRevisionFromDirectory(project.dir);
  const first = await inspect();
  expect(first).not.toHaveProperty("reviewWorkspace");
  expect(first.revisionId).toBe(before.revisionId);
  expect(first.sources.map((s) => s.file)).toEqual(["board.kicad_sch", "middle.kicad_sch", "leaf.kicad_sch"]);
  expect(first.entries).toEqual([
    {
      parentPin: { name: "IN", direction: "input", uuid: id(7) },
      childLabel: { name: "IN", shape: "input", uuid: id(8) },
      status: "bound",
      mapping: "direct-or-one-wire",
      childPins: [{ reference: "R1", number: "1", symbolUuid: id(10) }],
    },
  ]);
  expect(
    await inspect(path(2), { expectedRevision: first.revisionId, expectedChildSha256: first.sources[2]!.sha256 }),
  ).toEqual(first);
  const second = await inspect(path(3));
  expect(second.names).toEqual(first.names);
  expect(second.entries[0]?.childPins?.[0]?.reference).toBe("R2");
  expect((await captureDesignRevisionFromDirectory(project.dir)).revisionId).toBe(before.revisionId);
  expect(await readFile(file("leaf"), "utf8")).toBe(leaf);
});

test("unbound names, direction mismatch and absent exact annotations never map pins", async () => {
  const { inspect, write } = await fixture();
  await write("leaf", leaf.replace('"IN"', '"OUT"'));
  expect((await inspect()).entries.map((e) => [e.status, e.childPins])).toEqual([
    ["missing-child-label", null],
    ["missing-parent-pin", null],
  ]);
  await write("leaf", leaf.replace("shape input", "shape output"));
  expect((await inspect()).entries[0]).toMatchObject({ status: "direction-mismatch", childPins: null });
  for (const changed of [
    leaf.replace(path(2), path(2).replace(id(1), id(99))),
    leaf.replace(path(3), path(2)),
    leaf.replace("40 40", "39 40"),
  ]) {
    await write("leaf", changed);
    expect((await inspect()).entries[0]).toMatchObject({ mapping: "unknown", childPins: null });
  }
});

test("rejects stale revision and child digest independently, aliases and wrong paths", async () => {
  const { inspect, write, file } = await fixture();
  const saved = await inspect();
  for (const bad of ["/Channel/Channel/", "/" + id(5), path(9), path(2).replace(id(1), id(8))])
    await expect(inspect(bad)).rejects.toThrow();
  await write("middle", middle + "\n");
  await expect(inspect(path(2), { expectedRevision: saved.revisionId })).rejects.toThrow(/stale design/);
  await write("leaf", leaf + "\n");
  await expect(inspect(path(2), { expectedChildSha256: saved.sources[2]!.sha256 })).rejects.toThrow(/stale child/);
  await rename(file("leaf"), file("other"));
  await link(file("other"), file("leaf"));
  await expect(inspect()).rejects.toThrow(/unowned/);
  await unlink(file("leaf"));
  await symlink(file("other"), file("leaf"));
  await expect(inspect()).rejects.toThrow(/unowned/);
});

test("rejects malformed and ambiguous declarations", async () => {
  const { inspect, write } = await fixture();
  for (const [file, original, variants] of [
    ["board", root, [root.replace(id(3), id(2))]],
    [
      "middle",
      middle,
      [
        middle.replace(id(2), id(3)),
        middle.replace(pin, pin + pin.replace(id(7), id(17))),
        middle.replace('"IN"', '""'),
        middle.replace('"IN" ', ""),
        middle.replace("input", "invalid"),
        middle.replace("leaf.", "../leaf."),
      ],
    ],
    [
      "leaf",
      leaf,
      [
        leaf.slice(0, -1),
        leaf.replace(label, label + label.replace(id(8), id(18))),
        leaf.replace('"IN"', '" "'),
        leaf.replace('"IN" ', ""),
        leaf.replace("(shape input)", ""),
      ],
    ],
  ] as const) {
    for (const bad of variants) {
      await write(file, bad);
      await expect(inspect()).rejects.toThrow();
    }
    await write(file, original);
  }
});

test("managed review refuses sheet interfaces", async () => {
  const { project } = await fixture();
  const context = () => makeContext({ services: mockServices([project]), project, accessMode: "review" });
  await expect(
    createV2Registry().invoke("schematic_inspect", { sheetInterface: { symbolInstancePath: path(2) } }, context),
  ).rejects.toThrow(/requires a managed project in edit mode/);
});

test("external review still isolates ordinary inspection and refuses sheet interfaces", async () => {
  const { project, file } = await fixture();
  await rename(file("board"), file("native"));
  project.externalKicad = { boardSch: "native.kicad_sch", availableBoards: [] };
  const services = mockServices([project]);
  services.kicad.resolveCli = async () => null;
  const context = () => makeContext({ services, project, accessMode: "edit" });
  const reg = createV2Registry();
  const ordinary = await reg.invoke("schematic_inspect", {}, context);
  expect(ordinary.json).toHaveProperty("reviewWorkspace");
  await expect(
    reg.invoke("schematic_inspect", { sheetInterface: { symbolInstancePath: path(2) } }, context),
  ).rejects.toThrow(/requires a managed project in edit mode/);
  expect(await readFile(file("native"), "utf8")).toBe(root);
});
