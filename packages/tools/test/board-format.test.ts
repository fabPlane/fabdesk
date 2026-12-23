import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { KicadCli } from "@fabdesk/kicad";
import { captureDesignRevisionFromDirectory } from "@fabdesk/board-diff";
import { compatibleBoardBytes, restorePolygonClosures } from "../src/board-format";
import { runMutationTransaction } from "../src/mutation-kernel";
import { createHash } from "node:crypto";
import { createV2Registry } from "../src/v2/index";
import { contextFactory, mockServices, tempProject } from "./mock-services";

const original = `(kicad_pcb (version 20241229)
 (footprint "Q" (uuid "fp") (at 10 20) (fp_poly
 (pts (xy 0 0) (xy 1 0) (xy 0 1) (xy 0 0)) (layer "F.SilkS") (uuid "poly"))))`;
const moved = original.replace("10 20", "11 20");
const exported = moved.replace(" (xy 0 0))", " )");
const native = Buffer.from(exported.replace("20241229", "20261031"));

test("restore only explicit closure on an otherwise identical polygon in the same footprint", () => {
  expect(restorePolygonClosures(original, exported)).toContain("(xy 0 1) (xy 0 0)");
  for (const other of [
    exported.replace('"poly"', '"new"'),
    exported.replace('"fp"', '"other"'),
    exported.replace("xy 1 0", "xy 2 0"),
    moved,
  ]) {
    expect(restorePolygonClosures(original, other)).toBe(other);
  }
});

function exporter(output: string, target = "9.0", drops = 0): KicadCli {
  return {
    path: "mock-kicad-cli",
    version: "10.99.0",
    trace: async ({ command }) => {
      const arg = (name: string) => command[command.indexOf(name) + 1]!;
      if (command[2] === "downgrade") {
        expect(command).not.toContain("--force");
        expect(arg("--target")).toBe(target);
        await writeFile(arg("-o"), output);
        await writeFile(
          arg("--report"),
          `Target: KiCad ${target}\nApproximate: 0\nDrop: ${drops}\nCannot export: 0\n`,
        );
      } else if (command[1] !== "version") {
        expect(command.slice(1, 4)).toEqual(["pcb", "export", "pos"]);
        expect(await readFile(command.at(-1)!, "utf8")).toContain("(xy 0 1) (xy 0 0)");
      }
      return { stdout: target + ".2", stderr: "", exitCode: 0 };
    },
  };
}

test("unchanged format bypasses the CLI, unsupported changes and wrong export versions fail closed", async () => {
  const source = Buffer.from(original);
  expect(
    await compatibleBoardBytes(source, source, async () => {
      throw Error("unexpected CLI");
    }),
  ).toBe(source);
  await expect(
    compatibleBoardBytes(
      Buffer.from(original.replace("20241229", "20240108")),
      native,
      async () => null,
    ),
  ).rejects.toThrow("Refusing");
  await expect(
    compatibleBoardBytes(source, native, async () => exporter(native.toString())),
  ).rejects.toThrow("wrong PCB format");
  await expect(compatibleBoardBytes(source, native, async () => null)).rejects.toThrow(
    "requires a CLI",
  );
});

for (const [version, target] of [
  ["20241229", "9.0"],
  ["20260206", "10.0"],
] as const) {
  test(`KiCad ${target}: failed compatibility check publishes nothing and successful receipts hash restored bytes`, async () => {
    const project = await tempProject("format-" + version);
    const board = join(project.dir, "board.kicad_pcb");
    const source = original.replace("20241229", version);
    await writeFile(board, source);
    const transact = (drops: number) =>
      runMutationTransaction({
        project,
        operation: "pcb_place",
        normalizedArgs: { drops },
        stage: async (_, staged) => {
          await writeFile(join(staged.dir, "board.kicad_pcb"), native);
          await writeFile(join(staged.dir, "board.kicad_sch"), "(kicad_sch)");
        },
        prepareBoard: (before, after) =>
          compatibleBoardBytes(before, after, async () =>
            exporter(exported.replace("20241229", version), target, drops),
          ),
      });
    await expect(transact(1)).rejects.toThrow("lossy");
    expect(await readFile(board, "utf8")).toBe(source);
    expect(await Bun.file(join(project.dir, "board.kicad_sch")).exists()).toBe(false);
    const result = await transact(0);
    const saved = await readFile(board, "utf8");
    expect(saved).toContain("(at 11 20)");
    expect(saved).toContain("(xy 0 1) (xy 0 0)");
    expect(saved).toContain("(version " + version + ")");
    expect(result.resultRevision).toBe(
      (await captureDesignRevisionFromDirectory(project.dir)).revisionId,
    );
  });
}

test("pcb_copper returns the published revision and uses it for rollback", async () => {
  const project = await tempProject("compatible-copper");
  const path = join(project.dir, "board.kicad_pcb");
  await writeFile(path, original);
  const services = mockServices([project]);
  services.kicad.resolveCli = async () => exporter(exported);
  services.design.editBoardGeometry = async (dir) => {
    await writeFile(join(dir, "board.kicad_pcb"), native);
    return { createdIds: ["track"], deletedIds: [], revision: 2, saved: true };
  };
  const registry = createV2Registry();
  const factory = contextFactory(services, project);
  const result = await registry.invoke(
    "pcb_copper",
    {
      tracks: [
        { net: "VCC", layer: "F.Cu", width: 0.25, start: { x: 10, y: 20 }, end: { x: 11, y: 20 } },
      ],
    },
    (ref) => factory({ def: registry.get("pcb_copper")!, projectRef: ref }),
  );
  const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
  const expected = { before: { pcb: sha(original) }, after: { pcb: sha(await readFile(path)) } };
  expect(expected.after.pcb).not.toBe(sha(native));
  expect(result.json).toMatchObject(expected);
  const rollback = join(project.dir, ".fabdesk/native-revisions/last-accepted.json");
  expect(JSON.parse(await readFile(rollback, "utf8"))).toMatchObject(expected);
});
