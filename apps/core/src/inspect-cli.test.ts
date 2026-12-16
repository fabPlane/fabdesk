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
