import { describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  netlistJsonFrontend,
  checkNetlistJson,
} from "../../../vendor/fab_pcb/packages/compile/src/frontends/netlist-json";
import { validateNetlist } from "../../../vendor/fab_pcb/packages/compile/src/netlist";
import { createRegistry } from "../src";
import { NetlistFile } from "@fabdesk/protocol";
import { isVirtualPartWarning } from "../src/tools/core";
import { COMPILER_SOURCE_GUIDE, ERC_SOURCE_HINT } from "../src/tools/compiler-source-guide";
import { contextFactory, mockServices, tempProject } from "./mock-services";

async function invokeBuild(input: string | undefined, errorType?: string) {
  const project = await tempProject("source-guide");
  const board = join(project.dir, "board.kicad_pcb");
  await writeFile(board, "canonical sentinel");
  const base = mockServices([project]);
  const services = mockServices([project], {
    design: {
      ...base.design,
      build: async () => {
        const parsed = await netlistJsonFrontend.build({
          kind: "netlist-json",
          entrypoint: "circuit.netlist.json",
          files: input === undefined ? {} : { "circuit.netlist.json": input },
        });
        const errors = errorType
          ? [{ type: errorType, message: "native validation rejected" }]
          : parsed.diagnostics
              .filter((d) => d.severity === "error")
              .map((d) => ({ type: d.code, message: d.message }));
        return {
          ok: errors.length === 0,
          durationMs: 1,
          errors,
          warnings: [],
          counts: { components: 0, nets: 0, footprintsAdded: 0, footprintsPlaced: 0 },
        };
      },
    },
  });
  const registry = createRegistry();
  const factory = contextFactory(services, project);
  const output = await registry.invoke("circuit_build", {}, (ref) =>
    factory({
      def: registry.get("circuit_build")!,
      projectRef: ref,
      signal: new AbortController().signal,
      progress: () => {},
    }),
  );
  expect(await readFile(board, "utf8")).toBe("canonical sentinel");
  return output;
}

describe("selected compiler source guidance", () => {
  test.each([
    undefined,
    "{",
    "{}",
    JSON.stringify({ netlist: { components: [], nets: [{ name: "A", nodes: ["R1.1"] }] } }),
  ])(
    "malformed input receives actionable format and a validator-accepted next input: %s",
    async (input) => {
      const rejected = await invokeBuild(input);
      expect(rejected.isError).toBe(true);
      const json = rejected.json as { sourceGuide: typeof COMPILER_SOURCE_GUIDE };
      expect(json.sourceGuide).toBeDefined();
      expect(rejected.text).toContain("libSource: {lib, part}");
      expect(rejected.text).toContain("nodes: [{ref, pin}]");
      const nextInput = JSON.stringify(json.sourceGuide.example);
      const shape = checkNetlistJson(JSON.parse(nextInput), "circuit.netlist.json");
      expect(shape.diagnostics).toEqual([]);
      expect(shape.file).not.toBeNull();
      expect(validateNetlist(shape.file!.netlist).filter((d) => d.severity === "error")).toEqual(
        [],
      );
      const accepted = await invokeBuild(nextInput);
      expect(accepted.isError).toBe(false);
      expect((accepted.json as Record<string, unknown>).sourceGuide).toBeUndefined();
    },
  );
  test("electrical rejection retains its error without unrelated format help", async () => {
    const rejected = await invokeBuild(JSON.stringify(COMPILER_SOURCE_GUIDE.example), "erc_errors");
    expect(rejected.isError).toBe(true);
    expect((rejected.json as Record<string, unknown>).sourceGuide).toBeUndefined();
    expect(rejected.text).toContain("native validation rejected");
  });
  test("an ERC rejection says how the source states unused pins and undriven rails", async () => {
    const rejected = await invokeBuild(JSON.stringify(COMPILER_SOURCE_GUIDE.example), "erc_errors");
    expect(rejected.text).toContain("netlist.noConnects");
    expect(rejected.text).toContain("PWR_FLAG");
    expect((rejected.json as Record<string, unknown>).ercHelp).toBe(ERC_SOURCE_HINT);
    const other = await invokeBuild(JSON.stringify(COMPILER_SOURCE_GUIDE.example), "compile_job_failed");
    expect(other.text).not.toContain("netlist.noConnects");
    expect((other.json as Record<string, unknown>).ercHelp).toBeUndefined();
  });
  test("the source the ERC hint describes passes the compiler's and fabdesk's schema", () => {
    const source = {
      netlist: {
        components: [
          ...COMPILER_SOURCE_GUIDE.example.netlist.components,
          { ref: "#FLG01", value: "PWR_FLAG", footprint: "", libSource: { lib: "power", part: "PWR_FLAG" } },
          { ref: "J1", value: "Conn", footprint: "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical", libSource: { lib: "Connector_Generic", part: "Conn_01x02" } },
        ],
        nets: [
          { name: "A", nodes: [{ ref: "R1", pin: "1" }, { ref: "R2", pin: "1" }, { ref: "#FLG01", pin: "1" }] },
          { name: "B", nodes: [{ ref: "R1", pin: "2" }, { ref: "R2", pin: "2" }, { ref: "J1", pin: "1" }] },
        ],
        noConnects: [{ ref: "J1", pin: "2" }],
      },
    };
    const shape = checkNetlistJson(source, "circuit.netlist.json");
    expect(shape.diagnostics).toEqual([]);
    expect(validateNetlist(shape.file!.netlist).filter((d) => d.severity === "error")).toEqual([]);
    // fabdesk's own reader keeps the no-connects instead of stripping them.
    expect(NetlistFile.parse(source).netlist.noConnects).toEqual([{ ref: "J1", pin: "2" }]);
  });
  test("a power flag's missing footprint is not reported as a warning", () => {
    expect(isVirtualPartWarning({ type: "missing_footprint", message: "#FLG01 has no footprint; ImportNetlist will not place it on the board." })).toBe(true);
    expect(isVirtualPartWarning({ type: "missing_footprint", message: "R1 has no footprint; ImportNetlist will not place it on the board." })).toBe(false);
    expect(isVirtualPartWarning({ type: "single_node_net", message: "#x" })).toBe(false);
  });
  test("format help is bounded", () =>
    expect(JSON.stringify(COMPILER_SOURCE_GUIDE).length).toBeLessThan(2500));
});
