import { expect, test } from "bun:test";
import { mkdtemp, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inspectBoardFile } from "@fabdesk/tools";
import { cliUsage } from "./main";

const board = `(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (net 1 "P")
 (footprint "Test:Part" (layer "F.Cu") (at 20 30 90)
  (property "Reference" "J1") (attr smd dnp)
  (pad "1" smd rect (at 1 2 90) (size 2 1) (layers "F.Cu") (net 1))
  (pad "2" smd rect (at 0 0) (size 1 2) (layers "F.Cu"))
  (pad "3" smd rect (at 0 1) (size 1 1) (layers "F.Cu") (net "1")))
 (segment (start 22 29) (end 22 35) (width 0.2) (layer "F.Cu") (net 1)))`;

test("offline board facts include unassigned lands, DNP and literal numeric nets", () => {
  const bytes = Buffer.from(board);
  const q = inspectBoardFile(bytes, { references: ["J1"], nets: ["P"], pads: ["U9.1"] });
  expect(q.pads).toHaveLength(3);
  expect(q.pads?.[0]).toMatchObject({
    net: "P",
    x: 22,
    y: 29,
    land: { angle: 90, width: 2, height: 1 },
  });
  expect(q.pads?.[1]?.net).toBe("");
  expect(q.pads?.[2]?.net).toBe("1");
  expect(q.components?.[0]?.flags).toContain("dnp");
  expect(q.missing?.pads).toEqual(["U9.1"]);
  expect(q.segments?.[0]?.net).toBe("P");
  expect(inspectBoardFile(bytes, {}).pads).toBeUndefined();
  expect(() => inspectBoardFile(bytes, { edit: true })).toThrow();
  expect(cliUsage({ FABDESK_AGENT_INTERFACE: "substrate" })).not.toContain("fabpcb inspect");
});

test("agent shell reads a reusable request after an external edit with no endpoint or writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inspect-local-"));
  try {
    const pcb = join(dir, "board.kicad_pcb");
    const run = async () => {
      const p = Bun.spawn(
        [process.execPath, join(import.meta.dir, "main.ts"), "inspect", "--request", "@query.json"],
        { cwd: dir, env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" },
      );
      const result = await new Response(p.stdout).text();
      expect(await p.exited).toBe(0);
      return JSON.parse(result);
    };
    const fitted = board.replace("smd dnp", "smd");
    await writeFile(pcb, fitted);
    await writeFile(
      join(dir, "query.json"),
      JSON.stringify({ pinChecks: [{ pad: "J1.1", net: "P" }] }),
    );
    const before = await run();
    expect(before.pinChecks[0].status).toBe("match");
    const edited = fitted.replace('1 "P"', '1 "OTHER"');
    await writeFile(pcb, edited);
    const after = await run();
    expect(after.pinChecks[0].status).toBe("mismatch");
    expect(after.sha256).not.toBe(before.sha256);
    expect(await readFile(pcb, "utf8")).toBe(edited);
    expect((await readdir(dir)).sort()).toEqual(["board.kicad_pcb", "query.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("single paths resolve pad nets and keep branch lengths separate from main copper", () => {
  const end =
    '(footprint "Test:End" (layer "F.Cu") (at 22 35) (property "Reference" "U1") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1)))';
  const branch =
    '(footprint "Test:Tap" (layer "F.Cu") (at 26 32) (property "Reference" "TP1") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1))) (segment (start 22 32) (end 26 32) (width 0.2) (layer "F.Cu") (net 1))';
  const base = board.slice(0, -1) + end + branch;
  const read = (text: string) =>
    inspectBoardFile(Buffer.from(text + ")"), {
      paths: ["U1.1", "J1.2", "J1.3", "U9.1", "J1.1"].map((to) => ({ from: "J1.1", to })),
    }).paths!;
  const rows = read(base);
  expect(rows[0]).toMatchObject({
    net: "P",
    connected_path_mm: 6,
    all_segments_mm: 10,
    branches: [{ pad: "TP1.1", branch_mm: 4 }],
  });
  for (const row of rows.slice(1)) expect(row).toHaveProperty("error");
  for (const bad of [
    base + end,
    base.replace("end 22 35", "end 22 34"),
    base + '(arc (start 22 29) (mid 24 30) (end 22 35) (layer "F.Cu") (net 1))',
    base + '(zone (net 1) (layer "F.Cu") (polygon (pts (xy 10 10) (xy 20 10) (xy 20 30))))',
  ])
    expect(read(bad)[0]).toHaveProperty("error");
});

test("legacy footprint text gives the same pin, value and mating facts as current properties", () => {
  const fitted = board.replace("smd dnp", "smd");
  const legacy = fitted.replace(
    '(property "Reference" "J1")',
    '(fp_text user "U9") (fp_text reference "J1" (at 0 1) hide) (fp_text value "Socket")',
  );
  const request = {
    references: ["J1", "U9"],
    pinChecks: [{ pad: "J1.1", net: "P" }],
    mating: [
      {
        ref: "J1",
        side: "F.Cu",
        toleranceMm: 0.01,
        pads: [{ pad: "1", x: 22, y: 29, axisDeg: 90 }],
      },
    ],
  };
  const read = (text: string) => inspectBoardFile(Buffer.from(text), request);
  const result = read(legacy);
  expect(result.counts).toMatchObject({ footprints: 1, pads: 3 });
  expect(result.missing?.references).toEqual(["U9"]);
  expect(result.components?.[0]?.value).toBe("Socket");
  expect(result.pinChecks?.[0]?.status).toBe("match");
  expect(result.mating?.[0]?.status).toBe("match");
  const modern = read(fitted.replace("(attr smd", '(property "Value" "Socket") (attr smd'));
  expect(result).toEqual({ ...modern, sha256: result.sha256 });
  const mixed = read(
    legacy.replace("(attr smd", '(property "Reference" "U9") (property "Value" "") (attr smd'),
  );
  expect(mixed.components?.[0]).toMatchObject({ ref: "U9", value: "" });
  expect(mixed.pinChecks?.[0]?.status).toBe("unknown");
});
