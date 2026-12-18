import { expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm } from "node:fs/promises";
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

test("inspect --all reads the selected board including padless parts and unassigned pads", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inspect-all-"));
  try {
    const pcb = join(dir, "other board.kicad_pcb");
    const transformed = board.replace("(at 20 30 90)", "(transform (translate 20 30) (rotate 90))");
    const bytes = Buffer.from(
      transformed.slice(0, -1) +
        `
      (footprint "Test:Mount" (layer "B.Cu") (at 8 2) (property "Reference" "H1"))
      (via (at 22 35) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
      (arc (start 22 35) (mid 23 36) (end 24 35) (layer "F.Cu") (width 0.2) (net 1)))`,
    );
    await writeFile(pcb, bytes);
    const proc = Bun.spawn(
      [process.execPath, join(import.meta.dir, "main.ts"), "inspect", "--all", "--board", pcb],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    const result = JSON.parse(await new Response(proc.stdout).text());
    expect(await proc.exited).toBe(0);
    expect(result).toEqual(JSON.parse(JSON.stringify(inspectBoardFile(bytes, { all: true }))));
    expect(result.components).toHaveLength(2);
    expect(result.components[0]).toMatchObject({ ref: "J1", x: 20, y: 30, rot: 90 });
    expect(result.pads[0]).toMatchObject({ x: 22, y: 29, net: "P" });
    expect(result.pads).toHaveLength(3);
    expect(result.pads[1].net).toBe("");
    expect(result.segments).toHaveLength(1);
    expect(result.vias).toHaveLength(1);
    expect(result.arcNets).toEqual(["P"]);
    expect(inspectBoardFile(bytes, { references: ["H1"] }).pads).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("compare saved alternatives independently and resolve library references offline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inspect-experiment-"));
  try {
    const run = async (...args: string[]) => {
      const p = Bun.spawn(
        [process.execPath, join(import.meta.dir, "main.ts"), "inspect", ...args],
        {
          cwd: dir,
          env: { PATH: process.env.PATH, KICAD_SYMBOL_DIR: dir },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const output = await new Response(p.stdout).text();
      if (await p.exited) throw Error(await new Response(p.stderr).text());
      return JSON.parse(output);
    };
    const base = board.replace("(at 20", "(locked yes) (at 20");
    await writeFile(join(dir, "board.kicad_pcb"), base);
    await writeFile(
      join(dir, "other.kicad_pcb"),
      base
        .replace("20 30", "21 30")
        .replace("22 35", "22 36")
        .replace("(net 1))", '(net "OTHER"))'),
    );
    await writeFile(join(dir, "intent.json"), '{"source":"fixture","minWidthMm":{"P":0.3}}');
    const result = await run(
      "--compare",
      "other.kicad_pcb",
      "--compare",
      "board.kicad_pcb",
      "--intent",
      "intent.json",
      "--all",
    );
    expect(result.baseline.copper.P.minWidthMm).toBe(0.2);
    expect(result.baseline.review.checks[0].status).toBe("outside");
    expect(result.candidates[0].delta).toMatchObject({
      components: ["J1"],
      lockedChanged: ["J1"],
      padAssignments: ["J1.1"],
      straightMm: 1,
    });
    expect(result.candidates[1].delta.nets).toEqual([]);
    expect(await readFile(join(dir, "board.kicad_pcb"), "utf8")).toBe(base);
    await expect(run("--screen", "--pad", "J1.1")).rejects.toThrow("separately");
    await writeFile(
      join(dir, "Local.kicad_sym"),
      `(kicad_symbol_lib
      (symbol "Base" (property "Description" "Base part") (property "Datasheet" "https://example.org/base"))
      (symbol "Part" (extends "Base") (property "Description" "Derived part") (property "Datasheet" "https://example.org/part")))`,
    );
    const library = await run("--symbol", "Local:Part", "--symbol", "Local:Missing");
    expect(library.parts[0].description).toBe("Derived part");
    expect(library.parts[0].datasheet).toBe("https://example.org/part");
    expect(library.missing).toEqual([{ kind: "symbol", libId: "Local:Missing" }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("inspect flushes large JSON replies to slow pipe readers before exiting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inspect-pipe-"));
  try {
    const segment = '(segment (start 0 0) (end 1 1) (width 0.2) (layer "F.Cu") (net 1))';
    await writeFile(join(dir, "board.kicad_pcb"), board.slice(0, -1) + segment.repeat(8000) + ")");
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "inspect", "--all"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "inherit",
    });
    await Bun.sleep(400);
    const json = await new Response(p.stdout).json();
    expect(await p.exited).toBe(0);
    expect(json.segments).toHaveLength(8001);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("geometry filters saved polygons and rejects conflicting modes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "geometry-"));
  try {
    await writeFile(join(dir, "board.kicad_pcb"), board);
    const run = (...args: string[]) =>
      Bun.spawn(
        [process.execPath, join(import.meta.dir, "main.ts"), "inspect", "--geometry", ...args],
        {
          cwd: dir,
          env: { PATH: process.env.PATH },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
    const p = run("--pad", "J1.1");
    const data = await new Response(p.stdout).json();
    expect(await p.exited).toBe(0);
    expect(data.features).toHaveLength(1);
    expect(data.features[0].properties).toMatchObject({
      kind: "pad",
      ref: "J1",
      pad: "1",
      net: "P",
    });
    expect(await run("--all").exited).toBe(2);
    expect(await readdir(dir)).toEqual(["board.kicad_pcb"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);

test("inventory reports an unavailable override without installing or exposing unrelated variables", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inventory-"));
  try {
    const path = join(dir, "missing-python");
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "env", "inventory"], {
      cwd: dir,
      env: { PATH: dir, FABDESK_HOME: dir, FABDESK_PYTHON: path, FABDESK_TOKEN: "must-not-leak" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const raw = await new Response(p.stdout).text();
    expect(await p.exited).toBe(0);
    expect(raw).not.toContain("must-not-leak");
    expect(JSON.parse(raw).python).toMatchObject({
      path,
      source: "custom",
      error: "Python probe failed",
    });
    expect(JSON.parse(raw).hostPython).toBeNull();
    expect(await readdir(dir)).toEqual([]);
    if (process.platform !== "win32") {
      const shimDir = join(dir, "agent-python-managed-v2");
      await mkdir(shimDir, { recursive: true });
      await writeFile(join(shimDir, "python3"), "#!/bin/sh\necho shim\n", { mode: 0o700 });
      const p2 = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), "env", "inventory"], {
        cwd: dir,
        env: { PATH: shimDir, FABDESK_HOME: dir, FABDESK_PYTHON: path },
        stdout: "pipe",
        stderr: "pipe",
      });
      const data2 = await new Response(p2.stdout).json();
      expect(await p2.exited).toBe(0);
      expect(data2.hostPython).toBeNull();
    }
    expect(cliUsage({ FABDESK_AGENT_INTERFACE: "substrate" })).not.toContain("env inventory");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);

const hostPython = Bun.which("python3");
test.skipIf(!hostPython)(
  "inventory ignores project modules when checking Python imports",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "inventory-imports-"));
    try {
      await writeFile(join(dir, "numpy.py"), "open('unexpected', 'w').close()\n");
      const p = Bun.spawn(
        [process.execPath, join(import.meta.dir, "main.ts"), "env", "inventory"],
        {
          cwd: dir,
          env: {
            PATH: process.env.PATH,
            FABDESK_HOME: dir,
            FABDESK_PYTHON: hostPython!,
            FABDESK_HOST_PYTHON: hostPython!,
            PYTHONPATH: dir,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const data = await new Response(p.stdout).json();
      expect(await p.exited).toBe(0);
      expect(data.python.version).toMatch(/^3\./);
      expect(typeof data.python.modules.numpy.available).toBe("boolean");
      expect(data.hostPython).toBeNull();
      expect(await readdir(dir)).not.toContain("unexpected");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30000,
);
