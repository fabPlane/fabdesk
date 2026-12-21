import { expect, test } from "bun:test";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { createV2Registry } from "@fabdesk/tools";
import { findKicadCli, runDrc } from "@fabdesk/kicad";
import { board, clean, via, id } from "../../../packages/tools/test/cp5-fixture";
import {
  contextFactory,
  mockServices,
  tempProject,
} from "../../../packages/tools/test/mock-services";
import { createFpPcbDesign } from "../src/fp-pcb-design";
import { FpPcbBridgeClient } from "../src/fp-pcb-bridge";
import { FpPcbSessions } from "../src/fp-pcb-session";

const url = process.env["FABDESK_FP_PCB_TEST_URL"];
test.skipIf(!url || process.env["FABDESK_TEST_FREEROUTING"] !== "1")(
  "Freerouting repairs shorted tracks and preserves clean copper",
  async () => {
    const project = await tempProject("conflict-route");
    const bridge = new FpPcbBridgeClient({ url: url! });
    const sessions = new FpPcbSessions(() => bridge);
    const services = mockServices([project]);
    services.design = createFpPcbDesign({ bridge: () => bridge, sessions });
    const cli = await findKicadCli(process.env["KICAD_CLI"]);
    services.kicad.runDrc = (_, opts) => runDrc(cli!, opts);
    const registry = createV2Registry();
    const factory = contextFactory(services, project);
    const path = join(project.dir, "board.kicad_pcb");
    try {
      await writeFile(path, board);
      await writeFile(join(project.dir, "board.kicad_pro"), "{}");
      const result = await registry.invoke(
        "board_route",
        { router: "freerouting", ripConflicting: true, adopt: "never", timeoutSeconds: 45 },
        (projectRef) => factory({ projectRef, def: registry.get("board_route")! }),
      );
      expect(result.isError, result.text).toBe(false);
      const data = result.json as { variants: { candidatePath: string; status: string }[] };
      expect(data.variants[0]?.status, result.text).toBe("candidate");
      const candidate = join(project.dir, data.variants[0]!.candidatePath);
      const text = await readFile(candidate, "utf8");
      expect(text).toContain(clean);
      expect(text).toContain(via);
      expect(text).not.toContain(id);
      const report = await runDrc(cli!, {
        board: candidate,
        outFile: join(project.dir, "verify.json"),
      });
      expect(report.violations.filter((v) => v.rule === "shorting_items")).toEqual([]);
      expect(
        report.unconnected.filter((v) => v.items.some((i) => i.description.includes("[A]"))),
      ).toEqual([]);
      expect(await readFile(path, "utf8")).toBe(board);
    } finally {
      await sessions.dispose();
    }
  },
  90000,
);
