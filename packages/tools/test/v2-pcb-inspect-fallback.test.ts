import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createV2Registry } from "../src";
import type { DesignSelect, DesignService } from "../src/services";
import { contextFactory, mockServices, tempProject } from "./mock-services";

const SAVED_BOARD = `(kicad_pcb
  (version 20261025)
  (generator "pcbnew")
  (generator_version "10.99")
  (layers
    (0 "F.Cu" signal)
    (2 "B.Cu" signal)
  )
  (footprint "Resistor_SMD:R_0603"
    (layer "F.Cu")
    (transform (translate 10 20) (rotate 0) (scale 1 1))
    (property "Reference" "R1" (at 0 -1 0) (layer "F.SilkS"))
    (property "Value" "10k" (at 0 1 0) (layer "F.Fab"))
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu") (net "VIN"))
    (pad "2" smd rect (at 0.8 0) (size 0.8 0.8) (layers "F.Cu") (net "GND"))
  )
)
`;

async function setupV2Inspect(
  query: (select: DesignSelect) => Promise<Array<Record<string, unknown>>>,
  session: Pick<DesignService, "withBoardInspection"> = {},
) {
  const reg = createV2Registry();
  const project = await tempProject("v2-pcb-fallback");
  await writeFile(join(project.dir, "board.kicad_pcb"), SAVED_BOARD);
  const base = mockServices([project]);
  const services = mockServices([project], {
    design: {
      ...base.design,
      ...session,
      query: async (_dir, select) => query(select),
    },
  });
  const factory = contextFactory(services, project);
  return (args: Record<string, unknown>) =>
    reg.invoke("pcb_inspect", args, (ref) =>
      factory({
        def: reg.get("pcb_inspect")!,
        projectRef: ref,
        signal: new AbortController().signal,
        progress: () => {},
      }),
    );
}

describe("v2 pcb_inspect single-source fallback safety", () => {
  test("keep all live queries in one inspection scope and finish it even on failure", async () => {
    const events: string[] = [];
    const inspect = await setupV2Inspect(async (kind) => {
      events.push(kind);
      if (kind === "pads") throw new Error("bridge disconnected");
      return [];
    }, {
      withBoardInspection: async (_dir, read) => {
        events.push("start");
        try { return await read(); } finally { events.push("finish"); }
      },
    });
    await expect(inspect({ kinds: ["components", "pads"] })).rejects.toThrow("bridge disconnected");
    expect(events).toEqual(["start", "components", "pads", "finish"]);
  });

  test("never mixes live bridge data with saved-file fallback when bridge disconnects mid-inspection", async () => {
    const inspect = await setupV2Inspect(async (select) => {
      if (select === "components") {
        return [{ ref: "LIVE_ONLY", value: "99k", x: 1, y: 2, layer: 3 }];
      }
      throw new Error("Unable to connect: ECONNREFUSED 127.0.0.1:4101");
    });

    await expect(inspect({ kinds: ["components", "pads"] })).rejects.toThrow(/ECONNREFUSED/);
  });

  test("does not treat ECONNRESET as proof that no live bridge exists", async () => {
    const inspect = await setupV2Inspect(async () => {
      throw new Error("socket hang up: ECONNRESET");
    });

    await expect(inspect({ kinds: ["components"] })).rejects.toThrow(/ECONNRESET/);
  });

  test("falls back cleanly to saved file when bridge is absent before any live query succeeds", async () => {
    const inspect = await setupV2Inspect(async () => {
      throw new Error("Unable to connect: ECONNREFUSED 127.0.0.1:4101");
    });

    const res = await inspect({ kinds: ["components", "pads", "unrouted"] });
    const json = res.json as Record<string, any>;
    expect(json["reader"]).toBe("file");
    expect(json["results"]["components"]["rows"].map((r: any) => r.ref)).toEqual(["R1"]);
    expect(json["results"]["pads"]["total"]).toBe(2);
    expect(json["unavailable"]["unrouted"]).toBeTruthy();
  });

  test("omits stale saved padBbox/courtyardBbox when live component pose diverges from saved file", async () => {
    const inspect = await setupV2Inspect(async (select) => {
      if (select === "components") {
        // Moved in live editor from (10, 20) to (100, 200) without saving
        return [{ ref: "R1", value: "10k", x: 100, y: 200, rotation: 0, layer: 3 }];
      }
      return [];
    });

    const res = await inspect({ kinds: ["components"] });
    const json = res.json as Record<string, any>;
    expect(json["reader"]).toBe("bridge");
    const r1 = json["results"]["components"]["rows"][0];
    expect(r1).toMatchObject({ ref: "R1", x: 100, y: 200 });
    expect(r1.padBbox).toBeUndefined();
    expect(r1.courtyardBbox).toBeUndefined();
    expect(json["unavailable"]["component_geometry"]).toMatch(/without confirmed saved-revision equivalence/i);
  });

  test("omits unverified saved padBbox even when pose and footprint match (protects against unsaved pad edits)", async () => {
    const inspect = await setupV2Inspect(async (select) => {
      if (select === "components") {
        // Same footprint ID, same pose (10, 20), but pad was edited in live editor without saving.
        return [{ ref: "R1", value: "10k", footprint: "Resistor_SMD:R_0603", x: 10, y: 20, rotation: 0, layer: 3 }];
      }
      if (select === "pads") {
        return [{ component: "R1", number: "1", net: "VIN", x: 21, y: 20, width: 0.8, height: 0.8, layer: 3 }];
      }
      return [];
    });

    const res = await inspect({ kinds: ["components", "pads"] });
    const json = res.json as Record<string, any>;
    expect(json["reader"]).toBe("bridge");
    const r1 = json["results"]["components"]["rows"][0];
    expect(r1.padBbox).toBeUndefined();
    expect(r1.courtyardBbox).toBeUndefined();
    expect(json["results"]["pads"]["rows"][0]).toMatchObject({ component: "R1", x: 21 });
    expect(json["unavailable"]["component_geometry"]).toMatch(/without confirmed saved-revision equivalence/i);
  });

  test("attaches saved padBbox when live component explicitly confirms saved-revision equivalence", async () => {
    const savedRevision = createHash("sha256").update(SAVED_BOARD).digest("hex");
    const inspect = await setupV2Inspect(async (select) => {
      if (select === "components") {
        return [
          {
            ref: "R1",
            value: "10k",
            footprint: "Resistor_SMD:R_0603",
            x: 10,
            y: 20,
            rotation: 0,
            layer: 3,
            boardRevision: savedRevision,
          },
        ];
      }
      return [];
    });

    const res = await inspect({ kinds: ["components"] });
    const json = res.json as Record<string, any>;
    expect(json["reader"]).toBe("bridge");
    const r1 = json["results"]["components"]["rows"][0];
    expect(r1.padBbox).toBeDefined();
    expect(json["revision"]).toBe(savedRevision);
    expect(json["unavailable"]).toBeUndefined();
  });

  test("preserves authoritative live geometry and omits stale saved bbox on footprint replacement at same pose", async () => {
    const liveBbox = { minX: 7, minY: 18, maxX: 13, maxY: 22 };
    const inspectWithLiveBbox = await setupV2Inspect(async (select) => {
      if (select === "components") {
        return [
          {
            ref: "R1",
            value: "10k",
            footprint: "Resistor_SMD:R_1206",
            x: 10,
            y: 20,
            rotation: 0,
            layer: 3,
            padBbox: liveBbox,
          },
        ];
      }
      return [];
    });

    const resLive = await inspectWithLiveBbox({ kinds: ["components"] });
    const jsonLive = resLive.json as Record<string, any>;
    expect(jsonLive["reader"]).toBe("bridge");
    expect(jsonLive["revision"]).toBeNull();
    expect(jsonLive["provenance"]).toMatchObject({ source: "bridge", savedRevisionConfirmed: false });
    expect(jsonLive["results"]["components"]["rows"][0].padBbox).toEqual(liveBbox);
    expect(jsonLive["unavailable"]).toBeUndefined();

    const inspectNoLiveBbox = await setupV2Inspect(async (select) => {
      if (select === "components") {
        return [{ ref: "R1", value: "10k", footprint: "Resistor_SMD:R_1206", x: 10, y: 20, rotation: 0, layer: 3 }];
      }
      return [];
    });

    const resReplaced = await inspectNoLiveBbox({ kinds: ["components"] });
    const jsonReplaced = resReplaced.json as Record<string, any>;
    expect(jsonReplaced["reader"]).toBe("bridge");
    expect(jsonReplaced["results"]["components"]["rows"][0].padBbox).toBeUndefined();
    expect(jsonReplaced["unavailable"]["component_geometry"]).toMatch(/without confirmed saved-revision equivalence/i);
  });

  test("routing_quality explicitly discloses saved-file provenance (solo, with tracks, and with islandsOfNet)", async () => {
    let bridgeCalls = 0;
    const inspect = await setupV2Inspect(async () => {
      bridgeCalls++;
      return [];
    });

    // routing_quality alone makes zero bridge queries and must report reader="file".
    const solo = await inspect({ kinds: ["routing_quality"] });
    const soloJson = solo.json as Record<string, any>;
    expect(bridgeCalls).toBe(0);
    expect(soloJson["reader"]).toBe("file");
    expect(soloJson["routingQuality"]["source"]).toMatchObject({
      reader: "file",
      pcb: "board.kicad_pcb",
      revision: soloJson["revision"],
    });

    // Combined with live tracks (0 live tracks), routing_quality still discloses its separate saved-file source.
    const combined = await inspect({ kinds: ["tracks", "routing_quality"] });
    const combinedJson = combined.json as Record<string, any>;
    expect(bridgeCalls).toBe(1);
    expect(combinedJson["reader"]).toBe("bridge");
    expect(combinedJson["results"]["tracks"]["total"]).toBe(0);
    expect(combinedJson["routingQuality"]["source"]).toMatchObject({
      reader: "file",
      pcb: "board.kicad_pcb",
      revision: combinedJson["savedRevision"],
    });
    expect(combinedJson["revision"]).toBeNull();
    expect(combinedJson["savedRevision"]).toBe(soloJson["revision"]);
    expect(combined.text).toContain("separate from live bridge state");

    // Combined with islandsOfNet (live queries happen after routing_quality), provenance text still appears.
    const withIslands = await inspect({ kinds: ["routing_quality"], islandsOfNet: ["GND"] });
    const withIslandsJson = withIslands.json as Record<string, any>;
    expect(withIslandsJson["reader"]).toBe("bridge");
    expect(withIslands.text).toContain("separate from live bridge state");
  });

  test("rejects invalid root atom, truncated S-expressions, and trailing content in saved fallback", async () => {
    const invalidInputs = [
      { label: "invalid root atom", content: "(kicad_pcb_invalid (version 20240108))\n" },
      { label: "truncated S-expr", content: "(kicad_pcb (version 20240108)\n" },
      { label: "trailing content", content: "(kicad_pcb (version 20240108)) trailing\n" },
    ];
    for (const { content } of invalidInputs) {
      const reg = createV2Registry();
      const project = await tempProject("v2-pcb-invalid-sexpr");
      await writeFile(join(project.dir, "board.kicad_pcb"), content);
      const base = mockServices([project]);
      const services = mockServices([project], {
        design: {
          ...base.design,
          query: async () => {
            throw new Error("Unable to connect: ECONNREFUSED 127.0.0.1:4101");
          },
        },
      });
      const factory = contextFactory(services, project);
      await expect(
        reg.invoke("pcb_inspect", { kinds: ["components"] }, (ref) =>
          factory({
            def: reg.get("pcb_inspect")!,
            projectRef: ref,
            signal: new AbortController().signal,
            progress: () => {},
          }),
        ),
      ).rejects.toThrow(/Invalid/i);
    }
  });
});
