import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BoardLayer } from "@fp-pcb/proto";
import { createV2Registry } from "@fabdesk/tools";
import { applyRequestRules } from "../../../vendor/fab_pcb/packages/router/src/request-rules";
import type { RouteInput, RouteOptions } from "../../../vendor/fab_pcb/packages/router/src/types";
import { inspectProject } from "../src/finish-it-plan";
import { normalizeBridgeRouteSettings } from "../src/fp-pcb-design";
import { contextFactory, mockServices, tempProject } from "../../../packages/tools/test/mock-services";

const SAMPLE_PCB = `(kicad_pcb
  (version 20241229)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "VCC")
  (net 2 "SIG")
  (net 3 "USB_DP")
  (net 4 "USB_DN")
  (gr_rect (start 0 0) (end 40 30) (stroke (width 0.1) (type default)) (layer "Edge.Cuts") (uuid "11111111-1111-4111-8111-111111111111"))
  (segment (start 5 5) (end 15 5) (width 0.6) (layer "F.Cu") (net "VCC") (uuid "11111111-1111-4111-8111-111111111112"))
)\n`;

describe("PR #122 core integration regressions", () => {
  test("Item 4: normalized bridge route settings apply trackWidthMm to unseeded nets, preserve seeded perNet, and register differentialPairs in pinned router", () => {
    const normalized = normalizeBridgeRouteSettings({
      perNet: [
        { net: "VCC", widthMm: 0.6 },
        { net: "USB_DP", widthMm: 0.22 },
        { net: "USB_DN", widthMm: 0.22 },
      ],
      differentialPairs: [{ p: "USB_DP", n: "USB_DN", widthMm: 0.22, gapMm: 0.15, skewToleranceMm: 0.1 }],
      trackWidthMm: 0.3,
      clearanceMm: 0.18,
      viaDiameterMm: 0.6,
      viaDrillMm: 0.3,
      layers: ["F.Cu", "B.Cu"],
    });

    expect(normalized["trackWidthMm"]).toBe(0.3);
    expect(normalized["widthMm"]).toBeUndefined();
    expect(normalized["layers"]).toEqual([BoardLayer.BL_F_Cu, BoardLayer.BL_B_Cu]);
    expect(normalized["viaDiameterNm"]).toBe(600_000);
    expect(normalized["viaDrillNm"]).toBe(300_000);

    // Also verify legacy widthMm fallback maps to trackWidthMm without leaking widthMm.
    const fromLegacy = normalizeBridgeRouteSettings({ widthMm: 0.28 });
    expect(fromLegacy["trackWidthMm"]).toBe(0.28);
    expect(fromLegacy["widthMm"]).toBeUndefined();

    // Feed directly into vendor/fab_pcb's applyRequestRules to prove exact wire compatibility.
    const input: RouteInput = {
      outline: [],
      copperLayers: [BoardLayer.BL_F_Cu, BoardLayer.BL_B_Cu],
      nets: [
        { code: 1, name: "VCC" },
        { code: 2, name: "SIG" },
        { code: 3, name: "USB_DP" },
        { code: 4, name: "USB_DN" },
      ],
      pads: [],
      tracks: [],
      vias: [],
      keepouts: [],
      zones: [],
      obstacles: [],
      connections: [],
      rules: {
        minTrackWidth: 150_000,
        minClearance: 150_000,
        minViaDiameter: 450_000,
        minViaDrill: 200_000,
        default: {
          netClass: "Default",
          trackWidth: 200_000,
          clearance: 200_000,
          viaDiameter: 600_000,
          viaDrill: 300_000,
        },
        perNet: new Map(),
      },
    };

    applyRequestRules(input, normalized as RouteOptions);
    // Seeded VCC retains 0.6 mm (600_000 nm)
    expect(input.rules.perNet.get("VCC")?.trackWidth).toBe(600_000);
    // Unseeded SIG receives trackWidthMm = 0.3 mm (300_000 nm), NOT stock 0.2 mm!
    expect(input.rules.perNet.get("SIG")?.trackWidth).toBe(300_000);
    // Differential pair constraints are registered on input.differentialPairs
    expect(input.differentialPairs).toEqual([
      { p: "USB_DP", n: "USB_DN", widthMm: 0.22, gapMm: 0.15, skewToleranceMm: 0.1 },
    ]);
    expect(input.rules.perNet.get("USB_DP")?.trackWidth).toBe(220_000);
    expect(input.rules.perNet.get("USB_DN")?.trackWidth).toBe(220_000);
  });

  test("Item 5: board_check reports/drc.json satisfies production finish-it-plan inspectProject metadata requirements", async () => {
    const project = await tempProject("v2-finish-it");
    await writeFile(join(project.dir, "board.kicad_pcb"), SAMPLE_PCB);
    await writeFile(join(project.dir, "board.kicad_sch"), '(kicad_sch (version 20231120))\n');

    const services = mockServices([project]);
    services.kicad.runDrc = async () => ({
      violations: [],
      unconnected: [],
      schematicParity: [],
      counts: { errors: 0, warnings: 0, unconnected: 0 },
    });

    const reg = createV2Registry();
    const factory = contextFactory(services, project);
    const res = await reg.invoke("board_check", { erc: false }, (ref) =>
      factory({ def: reg.get("board_check")!, projectRef: ref }),
    );
    expect(res.isError).toBe(false);

    const assessed = await inspectProject(project.dir);
    expect(assessed.drcErrors).toBe(0);
    expect(assessed.drcUnconnected).toBe(0);
    expect(assessed.routed).toBe(true);
    expect(assessed.routeOpen).toBe(0);

    // Mutate PCB: Finish It must treat the previous reports/drc.json as stale because pcbRevision.sha256 differs.
    const editedPcb = SAMPLE_PCB + "\n; changed\n";
    expect(createHash("sha256").update(editedPcb).digest("hex")).not.toBe(
      createHash("sha256").update(SAMPLE_PCB).digest("hex"),
    );
    await writeFile(join(project.dir, "board.kicad_pcb"), editedPcb);
    const afterEdit = await inspectProject(project.dir);
    expect(afterEdit.drcErrors).toBeNull();
    expect(afterEdit.routed).toBe(false);
  });
});
