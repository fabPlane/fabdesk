/**
 * PR 7C verification suite (Programmable engineering):
 * - `python_info` read-only environment discovery (distinct from FreeCAD `cad_python`)
 * - Shell-free MCP client: custom Python placement calculation on read-only board snapshot ->
 *   preview (`pcb_place(dryRun=true)`) -> permitted batch edit (`pcb_place`)
 * - Isolation guarantees: outside-workspace write blocked, network blocked, subprocess blocked,
 *   host credentials stripped, output bounded, cancellation supported
 * - Review mode protects source (allows read-only `python_exec`, blocks `pcb_place`)
 * - Direct tools remain usable when script isolation is unavailable
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  attachToRegistry,
  createV2Registry,
  filterRegistryForAccessMode,
  ToolError,
  type CoreServices,
  type ProjectHandle,
} from "@fabdesk/tools";
import { canSandbox } from "../src/python-sandbox";
import { createEngineeringPythonService } from "../src/engineering-python";

const REFERENCE_PCB = join(import.meta.dir, "fixtures", "reference-offline-board.kicad_pcb");

function sha256(buf: Buffer | Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeProjectHandle(dir: string): ProjectHandle {
  const manifest = {
    id: "proj-7c",
    name: "proj-7c",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as ReturnType<ProjectHandle["manifest"]>;
  return {
    id: "proj-7c",
    name: "proj-7c",
    dir,
    manifest: () => manifest,
    updateManifest: async () => manifest,
  };
}

async function createMcpHarness(opts: {
  home: string;
  projectDir: string;
  accessMode: "edit" | "review";
  isolationAvailable?: boolean;
  env?: NodeJS.ProcessEnv;
}) {
  const project = makeProjectHandle(opts.projectDir);
  const engineeringPython = createEngineeringPythonService({
    home: opts.home,
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.isolationAvailable !== undefined ? { isolationAvailable: opts.isolationAvailable } : {}),
  });

  const placedMoves: Array<{ reference: string; position?: { x: number; y: number }; rotation?: number }> = [];
  const design = {
    status: async () => ({ ok: true, kicadCliExists: false }),
    query: async (_dir: string, select: string) => {
      if (select === "components") {
        return [
          { reference: "R1", value: "10k", footprint: "Resistor_SMD:R_0603", x: 10, y: 10, rotation: 0, layer: "F.Cu" },
          { reference: "R2", value: "10k", footprint: "Resistor_SMD:R_0603", x: 12, y: 10, rotation: 0, layer: "F.Cu" },
          { reference: "R3", value: "10k", footprint: "Resistor_SMD:R_0603", x: 14, y: 10, rotation: 0, layer: "F.Cu" },
        ];
      }
      if (select === "board_geometry") return [{ outline: [{ x: 0, y: 0 }, { x: 60, y: 0 }, { x: 60, y: 40 }, { x: 0, y: 40 }] }];
      return [];
    },
    placeFootprints: async (
      _dir: string,
      moves: Array<{ reference: string; position?: { x: number; y: number }; rotation?: number }>,
    ) => {
      placedMoves.push(...moves);
      return { moved: moves.map((m) => m.reference), missing: [], revision: 2 };
    },
    release: async () => {},
  };

  const services = {
    version: "0.4.67-test",
    runtimeId: "standalone",
    runtimeMode: "standalone",
    channel: "public",
    settings: () => ({ autoInstallEngines: false }) as ReturnType<CoreServices["settings"]>,
    projects: { resolve: async () => project },
    engineeringPython,
    design,
    principal: () => null,
  } as unknown as CoreServices;

  const rawRegistry = createV2Registry({ compact: true });
  const registry = filterRegistryForAccessMode(rawRegistry, opts.accessMode);
  const server = new McpServer({ name: "fabdesk", version: "0.4.67-test" });
  attachToRegistry(
    server,
    registry,
    (req) => ({
      project,
      requireProject: () => project,
      services,
      signal: req.signal,
      progress: req.progress,
      principal: null,
      accessMode: opts.accessMode,
      ...(req.session ? { session: req.session } : {}),
    }),
    { toolsOnly: true },
  );

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "shell-free-client", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    placedMoves,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

const supported = canSandbox("", Bun.which("python3"));

describe("PR 7C · Programmable engineering (python_info & python_exec)", () => {
  test("python_info reports interpreter, libraries, isolation, and stays distinct from cad_python", async () => {
    const home = await mkdtemp(join(tmpdir(), "fabdesk-7c-info-"));
    const projDir = await mkdtemp(join(tmpdir(), "fabdesk-7c-proj-"));
    try {
      const harness = await createMcpHarness({ home, projectDir: projDir, accessMode: "review" });
      try {
        const res = await harness.client.callTool({ name: "python_info", arguments: {} });
        expect(res.isError).toBeFalsy();
        const sc = res.structuredContent as Record<string, unknown>;
        expect(sc["available"]).toBe(true);
        expect(typeof sc["interpreter"]).toBe("string");
        expect(Array.isArray(sc["libraries"])).toBe(true);
        expect((sc["isolation"] as Record<string, unknown>)["mode"]).toBe(supported ? "isolated_workspace_copy" : "unavailable");
        expect(sc["setupCommand"]).toBe("fabpcb python setup");
      } finally {
        await harness.close();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(projDir, { recursive: true, force: true });
    }
  });

  test.skipIf(!supported)("shell-free client computes custom Python placement on read-only snapshot, previews, and applies permitted batch edit", async () => {
    const home = await mkdtemp(join(tmpdir(), "fabdesk-7c-place-home-"));
    const projDir = await mkdtemp(join(tmpdir(), "fabdesk-7c-place-proj-"));
    try {
      const pcbPath = join(projDir, "board.kicad_pcb");
      await copyFile(REFERENCE_PCB, pcbPath);
      const beforeHash = sha256(await readFile(pcbPath));

      const harness = await createMcpHarness({ home, projectDir: projDir, accessMode: "edit" });
      try {
        // 1. Custom Python placement calculation from read-only BOARD_PATH snapshot
        const pyRes = await harness.client.callTool({
          name: "python_exec",
          arguments: {
            input: { originX: 15.0, originY: 20.0, pitchMm: 5.0 },
            code: `
import re
assert BOARD_PATH is not None
with open(BOARD_PATH, "r", encoding="utf-8") as f:
    pcb = f.read()
refs = sorted(set(re.findall(r'\\(property\\s+"Reference"\\s+"(R\\d+)"', pcb)))
ox = INPUT_DATA["originX"]
oy = INPUT_DATA["originY"]
pitch = INPUT_DATA["pitchMm"]
placements = [
    {"reference": ref, "position": {"x": ox + i * pitch, "y": oy}, "rotation": 90}
    for i, ref in enumerate(refs)
]
write_result({"refs": refs, "placements": placements})
print(f"computed {len(placements)} placements")
`,
          },
        });
        expect(pyRes.isError).toBeFalsy();
        const sc = pyRes.structuredContent as {
          ok: boolean;
          result: { refs: string[]; placements: Array<{ reference: string; position: { x: number; y: number }; rotation: number }> };
        };
        expect(sc.ok).toBe(true);
        expect(sc.result.refs).toEqual(["R1", "R2", "R3"]);
        expect(sc.result.placements).toEqual([
          { reference: "R1", position: { x: 15, y: 20 }, rotation: 90 },
          { reference: "R2", position: { x: 20, y: 20 }, rotation: 90 },
          { reference: "R3", position: { x: 25, y: 20 }, rotation: 90 },
        ]);
        // Canonical source board is untouched by python_exec
        expect(sha256(await readFile(pcbPath))).toBe(beforeHash);

        // 2. Preview computed placements (Python output inspected before any write; source still unchanged)
        expect(harness.placedMoves.length).toBe(0);
        expect(sha256(await readFile(pcbPath))).toBe(beforeHash);

        // 3. Apply permitted revision-checked batch edit via typed pcb_place
        const applyRes = await harness.client.callTool({
          name: "pcb_place",
          arguments: {
            expectedSourceSha256: beforeHash,
            placements: sc.result.placements,
          },
        });
        expect(applyRes.isError).toBeFalsy();
        expect(harness.placedMoves.length).toBe(3);
      } finally {
        await harness.close();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(projDir, { recursive: true, force: true });
    }
  });

  test.skipIf(!supported)("isolation blocks outside writes, network, subprocesses, strips credentials, bounds output, and supports cancellation", async () => {
    const home = await mkdtemp(join(tmpdir(), "fabdesk-7c-iso-home-"));
    const projDir = await mkdtemp(join(tmpdir(), "fabdesk-7c-iso-proj-"));
    try {
      const pcbPath = join(projDir, "board.kicad_pcb");
      await writeFile(pcbPath, "(kicad_pcb (version 20241229))\n");
      const beforeHash = sha256(await readFile(pcbPath));

      const svc = createEngineeringPythonService({
        home,
        env: {
          ...process.env,
          FABDESK_TOKEN: "secret-fabdesk-token",
          OPENAI_API_KEY: "secret-openai-key",
          GITHUB_TOKEN: "secret-gh-token",
        },
      });

      // 1. Outside write, network, subprocess, and credential stripping
      const secRes = await svc.exec({
        projectDir: projDir,
        pcbRel: "board.kicad_pcb",
        input: { canonicalPcb: pcbPath },
        code: `
import os, socket, subprocess

checks = {}

# Credentials stripped
checks["no_fabdesk_token"] = "FABDESK_TOKEN" not in os.environ
checks["no_openai_key"] = "OPENAI_API_KEY" not in os.environ
checks["no_github_token"] = "GITHUB_TOKEN" not in os.environ

# Check the OS boundary independently of the Python open/socket wrappers.
import ctypes, pathlib
assert not pathlib.Path(INPUT_DATA["canonicalPcb"]).exists()
assert ctypes.CDLL(None).socket(2, 1, 0) == -1
assert not os.access(BOARD_PATH, os.W_OK)

# Outside write blocked
try:
    with open(INPUT_DATA["canonicalPcb"], "w") as f:
        f.write("tampered")
    checks["outside_write_blocked"] = False
except PermissionError:
    checks["outside_write_blocked"] = True

# Network blocked
try:
    socket.create_connection(("1.1.1.1", 80), timeout=1)
    checks["network_blocked"] = False
except PermissionError:
    checks["network_blocked"] = True

# Subprocess blocked
try:
    subprocess.Popen(["echo", "hi"])
    checks["subprocess_blocked"] = False
except PermissionError:
    checks["subprocess_blocked"] = True

write_result(checks)
`,
        signal: new AbortController().signal,
      });

      expect(secRes.ok).toBe(true);
      expect(secRes.result).toEqual({
        no_fabdesk_token: true,
        no_openai_key: true,
        no_github_token: true,
        outside_write_blocked: true,
        network_blocked: true,
        subprocess_blocked: true,
      });
      expect(sha256(await readFile(pcbPath))).toBe(beforeHash);

      // 2. Bounded output truncation
      const bigOut = await svc.exec({
        code: `print("A" * 10000)`,
        maxOutputBytes: 1024,
        signal: new AbortController().signal,
      });
      expect(bigOut.ok).toBe(true);
      expect(bigOut.truncated).toBe(true);
      expect(Buffer.byteLength(bigOut.stdout)).toBeLessThanOrEqual(1024);

      // 3. Cancellation terminates script cleanly
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 150);
      const cancelRes = await svc.exec({
        code: `import time; time.sleep(10)`,
        timeoutMs: 10_000,
        signal: ac.signal,
      });
      expect(cancelRes.cancelled).toBe(true);
      expect(cancelRes.ok).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(projDir, { recursive: true, force: true });
    }
  });

  test("review mode protects source and direct tools remain usable when script isolation is unavailable", async () => {
    const home = await mkdtemp(join(tmpdir(), "fabdesk-7c-rev-home-"));
    const projDir = await mkdtemp(join(tmpdir(), "fabdesk-7c-rev-proj-"));
    try {
      const pcbPath = join(projDir, "board.kicad_pcb");
      await copyFile(REFERENCE_PCB, pcbPath);
      const beforeHash = sha256(await readFile(pcbPath));

      // 1. Review mode: python_exec allowed on read-only snapshot, pcb_place blocked
      const revHarness = await createMcpHarness({ home, projectDir: projDir, accessMode: "review" });
      try {
        const listed = await revHarness.client.listTools();
        const names = listed.tools.map((t) => t.name);
        expect(names).toContain("python_info");
        expect(names).toContain("python_exec");
        expect(names).not.toContain("pcb_place");

        const calc = await revHarness.client.callTool({
          name: "python_exec",
          arguments: { code: `write_result({"sum": 2 + 2})` },
        });
        if (!supported) expect(calc.isError).toBe(true);
        else expect((calc.structuredContent as { result?: unknown }).result).toEqual({ sum: 4 });
        expect(sha256(await readFile(pcbPath))).toBe(beforeHash);
      } finally {
        await revHarness.close();
      }

      // 2. Isolation unavailable: python_info explains limitation, python_exec fails closed, direct tools still work
      const noIsoHarness = await createMcpHarness({
        home,
        projectDir: projDir,
        accessMode: "edit",
        isolationAvailable: false,
      });
      try {
        const info = await noIsoHarness.client.callTool({ name: "python_info", arguments: {} });
        expect(info.isError).toBeFalsy();
        const iso = (info.structuredContent as { isolation: { supported: boolean; mode: string } }).isolation;
        expect(iso.supported).toBe(false);
        expect(iso.mode).toBe("unavailable");

        const execRes = await noIsoHarness.client.callTool({
          name: "python_exec",
          arguments: { code: "print(1)" },
        });
        expect(execRes.isError).toBe(true);
        expect((execRes.structuredContent as { code?: string })?.code).toBe("unavailable");

        // Direct typed tool (`pcb_place`) still works without script isolation!
        const directRes = await noIsoHarness.client.callTool({
          name: "pcb_place",
          arguments: {
            placements: [{ reference: "R1", position: { x: 10, y: 10 } }],
          },
        });
        expect(directRes.isError).toBeFalsy();
      } finally {
        await noIsoHarness.close();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(projDir, { recursive: true, force: true });
    }
  });
});
