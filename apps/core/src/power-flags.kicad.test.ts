import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFpPcbDesign } from "./fp-pcb-design";
import { FpPcbBridgeClient } from "./fp-pcb-bridge";
import { FpPcbSessions } from "./fp-pcb-session";

const url = process.env["FABDESK_FP_PCB_TEST_URL"];
const workspace = process.env["FABDESK_FP_PCB_TEST_WORKSPACE"];

test.skipIf(!url || !workspace)(
  "powerDriven expands for compile only and leaves unmarked power inputs subject to ERC",
  async () => {
    const bridge = new FpPcbBridgeClient({ url: url! });
    const sessions = new FpPcbSessions(() => bridge);
    const design = createFpPcbDesign({ bridge: () => bridge, sessions });
    for (const powerDriven of [false, true]) {
      const projectDir = await mkdtemp(join(workspace!, "power-flag-"));
      const path = join(projectDir, "circuit.netlist.json");
      const source = JSON.stringify({
        netlist: {
          components: [
            {
              ref: "U1",
              value: "NE555P",
              footprint: "Package_DIP:DIP-8_W7.62mm",
              libSource: { lib: "Timer", part: "NE555P" },
            },
          ],
          nets: [
            {
              name: "VCC",
              nodes: [
                { ref: "U1", pin: "8" },
                { ref: "U1", pin: "4" },
              ],
              ...(powerDriven ? { powerDriven } : {}),
            },
            { name: "GND", nodes: [{ ref: "U1", pin: "1" }], powerDriven: true },
          ],
          noConnects: ["2", "3", "5", "6", "7"].map((pin) => ({ ref: "U1", pin })),
        },
        board: { widthMm: 30, heightMm: 30 },
      });
      try {
        await writeFile(path, source);
        const result = await design.build({ projectDir });
        expect(await readFile(path, "utf8")).toBe(source);
        if (powerDriven) expect(result.errors).toEqual([]);
        else expect(JSON.stringify(result.errors)).toContain("power_pin_not_driven");
      } finally {
        await sessions.release(projectDir);
        if (process.env["FABDESK_KEEP_TEST_PROJECT"] !== "1")
          await rm(projectDir, { recursive: true, force: true });
      }
    }
  },
  120_000,
);
