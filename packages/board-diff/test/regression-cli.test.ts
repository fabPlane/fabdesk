import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureDesignRevisionFromDirectory } from "../src/design-revision";
import { PCB_FROM, SCH_FROM } from "./fixtures";

let root: string, before: string, after: string, baseline: string;
const pcb = "board.kicad_pcb";
const sch = "board.kicad_sch";
const ref = ["--allow-ref", "R1"];
const both = [...ref, "--allow-net", "GND", "--allow-net", "VCC"];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "guard-"));
  before = join(root, "before");
  after = join(root, "after");
  for (const dir of [before, after]) {
    await mkdir(dir);
    await writeFile(join(dir, pcb), PCB_FROM);
    await writeFile(join(dir, sch), SCH_FROM);
  }
  baseline = (await captureDesignRevisionFromDirectory(before)).revisionId;
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function hashes() {
  const files: Record<string, string> = {};
  for (const dir of [before, after]) {
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      files[path] = createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
    }
  }
  return files;
}

async function cli(exit: number, flags: string[] = [], expected = baseline, json = true) {
  const original = await hashes();
  const result = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, "../src/regression-cli.ts"),
    "--before",
    before,
    "--after",
    after,
    ...(expected ? ["--baseline", expected] : []),
    ...flags,
    ...(json ? ["--json"] : []),
  ]);
  const output = result.stdout.toString();
  expect(await hashes()).toEqual(original);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode, output).toBe(exit);
  if (!json) return output;
  const data = JSON.parse(output);
  expect(data.status).toBe(["pass", "fail", "unverified"][exit]);
  if (data.before) {
    expect(data.before.revisionId).toBe(baseline);
    expect(data.after.revisionId).toBe(
      (await captureDesignRevisionFromDirectory(after)).revisionId,
    );
    for (const file of data.after.sourceFiles)
      expect(file.sha256).toBe(original[join(after, file.path)]);
  }
  return data;
}

const board = (text: string) => writeFile(join(after, pcb), text);
test("exact baseline and explicit component scope, text and JSON", async () => {
  expect((await cli(0)).changes).toEqual([]);
  await board(PCB_FROM.replace("10k", "22k"));
  expect((await cli(0, ref)).changes).toEqual([
    { kind: "electrical", detail: "PCB R1 value", allowed: true },
  ]);
  expect(await cli(1, [], baseline, false)).toContain("outside scope electrical");
  await cli(2, ref, "0".repeat(64));
  await cli(2, ref, "");
  await cli(2, ref, baseline.slice(0, 12));
  await cli(2, [...ref, "--allow-ref", "R404"]);
  await board(PCB_FROM.replace("10k", "22k").replace('"1k"', '"2k"'));
  expect((await cli(1, both)).violations).toContain("PCB R2 value");
});

test("each changed participant and both sides of a net reassignment need permission", async () => {
  await board(PCB_FROM.replace('(layers "F.Cu") (net 1 "GND")', '(layers "F.Cu") (net 2 "VCC")'));
  expect((await cli(0, both)).changes).toHaveLength(2);
  await cli(1, [...ref, "--allow-net", "VCC"]);
  await board(
    PCB_FROM.replaceAll('(layers "F.Cu") (net 1 "GND")', '(layers "F.Cu") (net 2 "VCC")'),
  );
  expect((await cli(1, both)).violations).toContain("GND -R2.2");
});

test("movement is separate from pad geometry and footprint identity", async () => {
  await board(PCB_FROM.replace("10 20 0", "10.001 20 0"));
  expect((await cli(0, ref)).changes).toEqual([
    { kind: "movement", detail: "PCB R1 moved", allowed: true },
  ]);
  await cli(1);
  for (const change of [
    PCB_FROM.replace("-0.8 0", "-0.81 0"),
    PCB_FROM.replace("R_0603", "R_0805"),
  ]) {
    await board(change);
    expect((await cli(1)).changes[0].kind).toBe("electrical");
    await cli(0, ref);
  }
});

test("sub-rounding copper edit and simultaneous unsupported changes", async () => {
  const changed = PCB_FROM.replace("0.25", "0.25001");
  await board(changed);
  expect((await cli(1, ["--allow-net", "GND"])).violations).toContain("Copper on VCC");
  await cli(0, ["--allow-net", "VCC"]);
  await board(changed.replace("50 40", "51 40"));
  await cli(2, both);
});

test("no inferred schematic connectivity or trust in metadata", async () => {
  await writeFile(join(after, sch), SCH_FROM.replace("10k", "22k"));
  const result = await cli(2, ref);
  expect(result.coverage).toContain("connectivity unavailable");
  expect(result.changes[0].detail).toBe("Schematic R1 value");
  await writeFile(join(after, sch), SCH_FROM.replace("70 38.1", "71 38.1"));
  await writeFile(join(after, "board.xml"), "<export/>");
  await cli(2, both);
  await writeFile(join(after, sch), SCH_FROM.replace("R2", "R1"));
  await cli(2, both);
});

test("missing and multiple boards, added and removed populated nets", async () => {
  await rm(join(after, pcb));
  await cli(2);
  await board(PCB_FROM.replaceAll("GND", "OTHER"));
  await cli(2, [...both, "--allow-net", "OTHER", "--allow-ref", "R2"]);
  await writeFile(join(after, "second.kicad_pcb"), PCB_FROM);
  await cli(2);
});

test("reject partial or ambiguous native captures", async () => {
  for (const invalid of [
    "broken",
    "(kicad_pcb)",
    PCB_FROM.slice(0, -2),
    PCB_FROM + "(extra)",
    PCB_FROM.replace("R2", "R1"),
    PCB_FROM.replaceAll("VCC", "GND"),
    PCB_FROM.replace('(net 2 "VCC")', '(net 1 "VCC")'),
    PCB_FROM.replace('(pad "2"', '(pad "1"'),
    PCB_FROM.replace("10 20 0", "oops"),
    PCB_FROM.replace("0.9 0.95", "0.9.1 0.95"),
    PCB_FROM.replace('(layers "F.Cu") (net 1 "GND")', '(layers "F.Cu") (net 2 "GND")'),
  ]) {
    await board(invalid);
    await cli(2, both);
  }
});

test("raw via and zone changes require their own net", async () => {
  for (const copper of [
    '(via (at 10 20) (size 0.8) (drill 0.4) (layers "F.Cu" "B.Cu") (net 1))',
    '(zone (net 1) (net_name "GND") (layer "F.Cu") (polygon (pts (xy 0 0) (xy 1 0) (xy 0 1))))',
  ]) {
    await board(PCB_FROM.trim().slice(0, -1) + copper + ")");
    await cli(1, [...ref, "--allow-net", "VCC"]);
    await cli(0, ["--allow-net", "GND"]);
  }
});

test("board-only coverage, unknown fields and corrupt baseline", async () => {
  for (const dir of [before, after]) await rm(join(dir, sch));
  baseline = (await captureDesignRevisionFromDirectory(before)).revisionId;
  expect((await cli(0)).coverage).toContain("No schematic");
  await board(PCB_FROM.replace("(size", "(unknown yes) (size"));
  await cli(2, both);
  const bad = PCB_FROM.replace("(width 0.25)", "(width invalid)");
  for (const dir of [before, after]) await writeFile(join(dir, pcb), bad);
  baseline = (await captureDesignRevisionFromDirectory(before)).revisionId;
  await cli(2);
});

test("unchanged malformed schematic and unexplained PCB changes cannot pass", async () => {
  await board(PCB_FROM + "\n");
  await cli(2);
  await board(PCB_FROM);
  for (const dir of [before, after]) await writeFile(join(dir, sch), SCH_FROM.replace("R2", "R1"));
  baseline = (await captureDesignRevisionFromDirectory(before)).revisionId;
  await cli(2);
});

const corpus = [
  "client-core/src/placement/fixtures/usb-timer.kicad_pcb",
  "tools/test/fixtures/routing-quality/ffc-seed.kicad_pcb",
  "kicad/test/fixtures/mini-two-layer.kicad_pcb",
  "kicad/test/fixtures/enclosure/board.kicad_pcb",
];

async function savedBoard(path: string) {
  const text = await readFile(join(import.meta.dir, "../..", path), "utf8");
  for (const dir of [before, after]) {
    await rm(join(dir, sch));
    await writeFile(join(dir, pcb), text);
  }
  baseline = (await captureDesignRevisionFromDirectory(before)).revisionId;
  return text;
}

for (const path of corpus) {
  test("unchanged saved board " + path, async () => {
    await savedBoard(path);
    expect((await cli(0)).changes).toEqual([]);
  });
}

test("USB timer value, transform and named endpoint permissions", async () => {
  const usb = await savedBoard(corpus[0]!);
  await board(usb.replace('"USB4135-GF-A"', '"other connector"'));
  expect((await cli(1, ref)).violations).toContain("PCB J1 value");
  const connector = ["--allow-ref", "J1"];
  await cli(0, connector);
  await board(usb.replace("(translate 16 23.1)", "(translate 17 23.1)"));
  expect((await cli(0, connector)).changes[0].kind).toBe("movement");
  await board(usb.replace('(net "/CC1")', '(net "/CC2")'));
  const nets = ["--allow-net", "/CC1", "--allow-net", "/CC2"];
  expect((await cli(1, nets)).violations).toContain("/CC1 -J1.A5");
  await cli(0, [...connector, ...nets]);
  await board(usb.replace("(scale 1 1)", "(scale 1 1) (unknown 1)"));
  await cli(2, connector);
});

test("USB timer repeated shield pads retain physical multiplicity and one logical assignment", async () => {
  const usb = await savedBoard(corpus[0]!);
  const first = usb.indexOf('(pad "S1"');
  const shield = usb.slice(first, usb.indexOf('(pad "S1"', first + 1));
  await board(usb.replace(shield, ""));
  expect((await cli(1)).violations).toContain("PCB J1 pads");
  await board(usb.replace(shield, shield.replace('"/GND"', '"/VBUS"')));
  const report = await cli(2, ["--allow-ref", "J1", "--allow-net", "/GND", "--allow-net", "/VBUS"]);
  expect(report.unverified[0]).toContain("Conflicting pad assignment");
});

test("unassigned keepout edits cannot be allowed", async () => {
  const mini = await savedBoard(corpus[2]!);
  await board(mini.replace("(xy 112 105)", "(xy 111 105)"));
  expect((await cli(2, ["--allow-net", "GND"])).unverified).toContain(
    "Unassigned copper or keepout changed",
  );
});

test("enclosure NPTH holes are physical only", async () => {
  const enclosure = await savedBoard(corpus[3]!);
  await board(enclosure.replace("(drill 2.2)", "(drill 2.3)"));
  expect((await cli(1)).violations).toContain("PCB H1 pads");
  await board(enclosure.replace("(drill 2.2)", '(drill 2.2) (net "GND")'));
  await cli(2, ["--allow-ref", "H1"]);
});

test("omitted coordinates require an unambiguous native capture", async () => {
  const unplaced = PCB_FROM.replace(/\(at [^)]*\)/g, "");
  await writeFile(join(before, pcb), unplaced);
  baseline = (await captureDesignRevisionFromDirectory(before)).revisionId;
  await board(unplaced);
  await cli(0);
  await board(PCB_FROM.replace("(at 10 20 0)", ""));
  expect((await cli(2)).unverified[0]).toContain("Unresolved placement");
});
