import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const REFERENCE_PCB = join(import.meta.dir, "fixtures/reference-offline-board.kicad_pcb");

const MINI_PCB = `(kicad_pcb
  (version 20261025)
  (generator "pcbnew")
  (generator_version "10.99")
  (layers
    (0 "F.Cu" signal)
    (2 "B.Cu" signal)
    (25 "Edge.Cuts" user)
  )
  (footprint "LED_SMD:LED_0603"
    (layer "F.Cu")
    (transform (translate 24 7) (rotate 0) (scale 1 1))
    (property "Reference" "D1" (at 0 -1 0) (layer "F.SilkS"))
    (property "Value" "RED" (at 0 1 0) (layer "F.Fab"))
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu") (net "LED_A"))
    (pad "2" smd rect (at 0.8 0) (size 0.8 0.8) (layers "F.Cu") (net "GND"))
  )
  (footprint "Resistor_SMD:R_0603"
    (layer "F.Cu")
    (transform (translate 10 10) (rotate 0) (scale 1 1))
    (property "Reference" "R1" (at 0 -1 0) (layer "F.SilkS"))
    (property "Value" "1k" (at 0 1 0) (layer "F.Fab"))
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu") (net "VCC"))
    (pad "2" smd rect (at 0.8 0) (size 0.8 0.8) (layers "F.Cu") (net "LED_A"))
  )
  (segment (start 10.8 10) (end 23.2 7) (width 0.25) (layer "F.Cu") (net "LED_A") (uuid "s1"))
)
`;

async function connectOfflineStandalone(extraArgs: string[] = []) {
  const home = await mkdtemp(join(tmpdir(), "fabdesk-offline-"));
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    FABDESK_LOG_LEVEL: "error",
    FABDESK_NONINTERACTIVE: "1",
    // Point bridge & KiCad to guaranteed-absent locations so no local install leaks into the test.
    FABDESK_FP_PCB_BRIDGE_URL: "http://127.0.0.1:1",
    KICAD_CLI: "/nonexistent/kicad-cli",
    PATH: "/nonexistent",
  };
  delete env["FABDESK_MCP_V2_DOMAINS"];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["run", join(import.meta.dir, "../src/main.ts"), "mcp", "--standalone", "--data-dir", home, ...extraArgs],
    env,
    stderr: "ignore",
  });
  const client = new Client({ name: "offline-test-agent", version: "0" }, {});
  await client.connect(transport);
  return { client, home };
}

describe("offline diagnostics and saved-board inspection over stdio MCP (PR 3)", () => {
  test("fabplane_status works with no project, no login, no KiCad, and no bridge", async () => {
    const { client } = await connectOfflineStandalone();
    try {
      const res = await client.callTool({ name: "fabplane_status", arguments: {} });
      expect(res.isError).toBeFalsy();
      const data = res.structuredContent as Record<string, any>;
      expect(data["contractVersion"]).toBe(1);
      expect(data["runtime"]).toBe("standalone");
      expect(data["project"]).toBeNull();
      expect(data["capabilities"]["savedPcb"]).toEqual({ state: "ready" });
      expect(["missing", "ready"]).toContain(data["capabilities"]["kicadCli"]["state"]);
      expect(typeof data["capabilities"]["kicadCli"]["bridgeCompatible"]).toBe("boolean");
      expect(data["capabilities"]["pcbBridge"]["state"]).toBe("stopped");
      expect(data["capabilities"]["routers"]["freerouting"]["state"]).not.toBe("ready");
      expect(data["capabilities"]["routers"]["fab_router"]["state"]).not.toBe("ready");
      expect(data["capabilities"]["cloud"]["state"]).toBe("signed_out");
    } finally {
      await client.close();
    }
  }, 30_000);

  test("inspects a lone saved .kicad_pcb file, detects changes, and rejects malformed files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fabdesk-lone-pcb-"));
    const pcbPath = join(dir, "solo.kicad_pcb");
    await writeFile(pcbPath, MINI_PCB);
    const beforeHash = createHash("sha256").update(await readFile(pcbPath)).digest("hex");

    const { client } = await connectOfflineStandalone(["--project", pcbPath]);
    try {
      const inspected = await client.callTool({
        name: "pcb_inspect",
        arguments: { kinds: ["components", "pads", "tracks", "vias", "unrouted"] },
      });
      expect(inspected.isError).toBeFalsy();
      const data = inspected.structuredContent as Record<string, any>;
      expect(data["reader"]).toBe("file");
      expect(data["revision"]).toBe(beforeHash);
      expect(data["copperLayers"]).toEqual(["F.Cu", "B.Cu"]);
      expect(data["results"]["components"]["rows"].map((r: any) => r.ref).sort()).toEqual(["D1", "R1"]);
      expect(data["results"]["pads"]["total"]).toBe(4);
      expect(data["results"]["tracks"]["total"]).toBe(1);
      expect(data["results"]["vias"]["total"]).toBe(0);
      expect(data["unavailable"]["unrouted"]).toBeTruthy();

      // Source file must remain untouched.
      const afterHash = createHash("sha256").update(await readFile(pcbPath)).digest("hex");
      expect(afterHash).toBe(beforeHash);

      // Modifying the board on disk produces a new revision on the next inspection.
      await writeFile(pcbPath, MINI_PCB.replace("(value \"RED\"", "(value \"GREEN\"").replace('"RED"', '"GREEN"'));
      const updated = await client.callTool({
        name: "pcb_inspect",
        arguments: { kinds: ["components"] },
      });
      expect(updated.isError).toBeFalsy();
      expect((updated.structuredContent as Record<string, any>)["revision"]).not.toBe(beforeHash);

      // Native DRC must report unavailable (not passed) when KiCad CLI is missing.
      const drc = await client.callTool({
        name: "board_check",
        arguments: { drc: true, erc: false },
      });
      expect(drc.isError).toBe(true);
    } finally {
      await client.close();
    }

    // Malformed PCB file fails explicitly rather than returning 0 components.
    const badDir = await mkdtemp(join(tmpdir(), "fabdesk-bad-pcb-"));
    const badPath = join(badDir, "broken.kicad_pcb");
    await writeFile(badPath, "not a kicad s-expression at all");
    const { client: badClient } = await connectOfflineStandalone(["--project", badPath]);
    try {
      const badRes = await badClient.callTool({ name: "pcb_inspect", arguments: { kinds: ["components"] } });
      expect(badRes.isError).toBe(true);
      expect(JSON.stringify(badRes.content)).toMatch(/Invalid or unsupported KiCad PCB/i);
    } finally {
      await badClient.close();
    }
  }, 60_000);

  test("reference PCB offline inspection yields exact expected parts, layers, pads, segments, vias, and D1 coordinates", async () => {
    expect(existsSync(REFERENCE_PCB)).toBe(true);
    const dir = await mkdtemp(join(tmpdir(), "fabdesk-ref-pcb-"));
    const copied = join(dir, "board.kicad_pcb");
    await copyFile(REFERENCE_PCB, copied);
    const beforeHash = createHash("sha256").update(await readFile(copied)).digest("hex");

    const { client } = await connectOfflineStandalone(["--project", copied]);
    try {
      const res = await client.callTool({
        name: "pcb_inspect",
        arguments: { kinds: ["components", "pads", "tracks", "vias", "unrouted"] },
      });
      expect(res.isError).toBeFalsy();
      const data = res.structuredContent as Record<string, any>;
      expect(data["reader"]).toBe("file");
      expect(data["revision"]).toBe(beforeHash);
      expect(data["copperLayers"]).toEqual(["F.Cu", "B.Cu"]);
      const components = data["results"]["components"]["rows"] as Array<Record<string, any>>;
      expect(components.map((c) => c["ref"]).sort()).toEqual(["D1", "J1", "R1", "R2", "R3"]);
      const d1 = components.find((c) => c["ref"] === "D1");
      expect(d1).toMatchObject({ x: 24, y: 7 });
      expect(data["results"]["pads"]["total"]).toBe(10);
      expect(data["results"]["tracks"]["total"]).toBe(15);
      expect(data["results"]["vias"]["total"]).toBe(0);
      expect(data["unavailable"]["unrouted"]).toBeTruthy();

      const afterHash = createHash("sha256").update(await readFile(copied)).digest("hex");
      expect(afterHash).toBe(beforeHash);
    } finally {
      await client.close();
    }
  }, 30_000);
});
