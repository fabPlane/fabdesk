import { expect, test, spyOn } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exportNetlist } from "@fabdesk/kicad";
import { findNgspice, runNgspice } from "@fabdesk/sim";
import { createV2Registry } from "../src/v2";
import { contextFactory, mockServices, tempProject } from "./mock-services";

const fixture = (suffix: string) => Bun.file(join(import.meta.dir, "fixtures/divider." + suffix)).text();
const deck = await fixture("cir");
const ngspice = await findNgspice();
const cli = Bun.which("kicad-cli") ?? "/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli";
const corners = {
  targetNode: "OUT",
  minV: 2.5,
  maxV: 3.75,
  cases: [{ V1: 5 }, { R1: 3000 }, { V1: -4, R2: 1000 }],
};

async function setup() {
  const project = await tempProject();
  const services = mockServices([project]);
  const files = new Map([
    ["board.kicad_sch", await fixture("kicad_sch")],
    ["exports/circuit.cir", "keep export"],
    ["reports/spice.json", "keep report"],
  ]);
  for (const [file, data] of files) await Bun.write(join(project.dir, file), data);
  const scratch: string[] = [];
  const source = { deck };
  services.kicad.exportNetlist = async (_, { output }) => {
    scratch.push(dirname(output));
    await Bun.write(output, source.deck);
    return { paths: [output] };
  };
  services.sim.findNgspice = (explicit, signal) => findNgspice(explicit ?? undefined, signal);
  services.sim.runSpiceSimulation = async (opts) => ({
    ...(await runNgspice(opts.ngspicePath!, opts.netlist, { kind: "op" }, opts.signal, opts.strictOp)),
    durationMs: 0,
  });
  const reg = createV2Registry({ includeSim: true });
  const factory = contextFactory(services, project);
  const controller = new AbortController();
  async function run(args: unknown = { corners }) {
    const result = await reg.invoke("sim_run", args, (projectRef, def) =>
      factory({ projectRef, def, signal: controller.signal, progress() {} }),
    );
    return result.json as { status: string; results: { voltageV: number; status: string }[] };
  }
  async function unchanged() {
    for (const [file, data] of files) expect(await Bun.file(join(project.dir, file)).text()).toBe(data);
    for (const dir of scratch) expect(existsSync(dir)).toBe(false);
  }
  return { run, services, source, unchanged, controller };
}

for (const native of [false, true]) {
  test.skipIf(!ngspice || (native && !existsSync(cli)))(
    `sim_run divider with real ngspice and ${native ? "native KiCad" : "export fixture"}`,
    async () => {
      const { run, services, unchanged } = await setup();
      if (native) {
        services.kicad.resolveCli = async () => ({ path: cli, version: "10.0.4" });
        services.kicad.exportNetlist = exportNetlist;
      }
      const result = await run();
      expect(result.status).toBe("FAIL");
      expect(result.results.map((r) => r.status)).toEqual(["PASS", "PASS", "FAIL"]);
      expect(result.results.map((r) => r.voltageV)).toEqual([(5 * 3) / 4, (5 * 3) / 6, -4 / 2]);
      expect(result).toMatchObject({
        schematicSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        netlistSha256: expect.any(String),
      });
      expect((await run({ corners: { ...corners, cases: [{ R2: 3000 }] } })).status).toBe("PASS");
      await unchanged();
    },
    20000,
  );
}

test("invalid decks and missing refs never reach the engine", async () => {
  const { services, source, run, unchanged } = await setup();
  let probes = 0;
  services.sim.findNgspice = async () => {
    probes++;
    return null;
  };
  for (const line of [
    ".include missing.lib",
    ".model X D",
    ".control\nshell echo unsafe\n.endc",
    ".op",
    "D1 OUT 0 missing",
    "R1 OUT 0 2",
    "R3 out 0 1",
    "R3 X Y 2",
    "R3 OUT 0 {a}",
    "R3 OUT 0 0",
    "R3 OUT 0 1;quit",
    "R3 OUT 0 2\0",
    "R3 OUT 0 2Ω",
    "R3 OUT 0 1 extra",
    "V2 OUT 0 sin(1)",
    " ".repeat(17000),
    Array.from({ length: 62 }, (_, i) => `R${i + 3} OUT 0 1`).join("\n"),
  ]) {
    source.deck = deck.replace(".end", line + "\n.end");
    expect((await run()).status).toBe("UNKNOWN");
  }
  source.deck = deck;
  for (const change of [{ targetNode: "MISSING" }, { cases: [{ V1: 1 }, { R10: 3 }] }])
    expect((await run({ corners: { ...corners, ...change } })).status).toBe("UNKNOWN");
  expect((await run({ engine: "spicey", corners })).status).toBe("UNKNOWN");
  expect((await run({ analysis: "tran", corners })).status).toBe("UNKNOWN");
  expect(probes).toBe(0);
  expect((await run()).status).toBe("UNKNOWN");
  expect(probes).toBe(1);
  await unchanged();
});

test("bounded inputs, missing results and cancellation", async () => {
  const { run, services, controller, unchanged } = await setup();
  for (const cases of [
    [],
    [{}],
    Array(17).fill({ V1: 1 }),
    [{ R1: 0 }],
    [{ V1: Infinity }],
    [{ R1: "1k" }],
    [{ V1: 1001 }],
  ])
    await expect(run({ corners: { ...corners, cases } })).rejects.toThrow("invalid arguments");
  services.sim.findNgspice = async () => "ngspice";
  services.sim.runSpiceSimulation = async () => ({
    engine: "ngspice",
    analysis: "op",
    columns: [],
    rows: [],
    durationMs: 0,
  });
  expect((await run()).status).toBe("UNKNOWN");
  services.sim.runSpiceSimulation = async ({ signal }) => {
    controller.abort();
    signal!.throwIfAborted();
    throw new Error("unreachable");
  };
  await expect(run()).rejects.toThrow("cancelled");
  await unchanged();
});

test.skipIf(process.platform === "win32")(
  "deadline kills even a TERM-ignoring simulator and removes scratch",
  async () => {
    const { run, services, unchanged } = await setup();
    const dir = await mkdtemp(join(tmpdir(), "corner-test-"));
    const path = join(dir, "stall");
    const marker = join(dir, "started");
    await Bun.write(
      path,
      `#!/bin/sh
trap '' TERM
pwd > "${marker}"
exec sleep 30
`,
    );
    await chmod(path, 0o700);
    services.sim.findNgspice = async () => path;
    const timeout = AbortSignal.timeout(1500);
    const timer = spyOn(AbortSignal, "timeout").mockReturnValue(timeout);
    try {
      expect(await run()).toMatchObject({ status: "UNKNOWN", reason: "Corner check timed out" });
      expect(timer).toHaveBeenCalledWith(15000);
      expect(existsSync((await Bun.file(marker).text()).trim())).toBe(false);
      await unchanged();
    } finally {
      timer.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
