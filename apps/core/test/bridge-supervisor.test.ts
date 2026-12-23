import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  availableLoopbackPort,
  buildCombinedBridgeCommand,
  corePcbEnvironment,
  PcbSupervisor,
  probeBridgeHealth,
  resolvePcbBackend,
} from "@fabdesk/kicad/pcb-supervisor";

const CORE_MAIN = join(import.meta.dir, "../src/main.ts");
const REFERENCE_PCB = join(import.meta.dir, "../../../packages/kicad/test/fixtures/mini-two-layer.kicad_pcb");
const BUNDLED_KICAD_10_99 = join(import.meta.dir, "../../../dist/pcb/linux-x64/kicad/kicad-cli");
const BUNDLED_KICAD_LIB = join(import.meta.dir, "../../../dist/pcb/linux-x64/kicad/lib");
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!().catch(() => undefined);
  }
});

async function startFakeBridge(payload: Record<string, unknown>): Promise<{ url: string; server: ReturnType<typeof Bun.serve> }> {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/health") {
        return Response.json(payload);
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(async () => {
    server.stop(true);
  });
  return { url: `http://127.0.0.1:${server.port}`, server };
}

describe("PR 5: unified executable bridge role and shared non-Electron supervisor", () => {
  test("combined `fabdesk-core bridge` subcommand starts, serves /health with runtime identity, keeps stdout clean, and cleans up socket dir on stop", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "fabdesk-bridge-ws-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    const port = await availableLoopbackPort();
    const runtimeId = "rt-pr5-subcommand";

    const cmd = buildCombinedBridgeCommand({
      executable: process.execPath,
      executableArgs: ["run", CORE_MAIN],
      cwd: workspace,
      kicadCli: "/nonexistent/kicad-cli",
      workspaceRoot: workspace,
      url: `http://127.0.0.1:${port}`,
      fixedUrl: true,
      runtimeId,
      ownerPid: process.pid,
    });

    const supervisor = new PcbSupervisor(cmd);
    cleanups.push(() => supervisor.stop());

    const env = await supervisor.start({ timeoutMs: 15_000 });
    expect(supervisor.isOwned()).toBe(true);
    expect(env.FABDESK_FP_PCB_BRIDGE_URL).toBe(`http://127.0.0.1:${port}`);
    expect(env.FABDESK_BRIDGE_SUPERVISED_BY).toBe("core");

    const health = await probeBridgeHealth(`http://127.0.0.1:${port}`);
    expect(health).toMatchObject({
      name: "@fp-pcb/bridge",
      runtimeId,
      ownerPid: process.pid,
      workspaceRoot: workspace,
    });

    const sockDir = cmd.env.KICAD_SOCKET_DIR!;
    expect(sockDir).toBeTruthy();
    expect(existsSync(sockDir)).toBe(true);
    // Budget the generated directory plus both KiCad socket names under a 60-byte tmpdir.
    expect(Buffer.byteLength(join("x".repeat(60), basename(sockDir), "api-0123456789ab-events.sock"))).toBeLessThan(104);

    // A second supervisor pointing at the same compatible runtime reuses the bridge and does NOT own it.
    const second = new PcbSupervisor({
      ...cmd,
      env: { ...cmd.env },
    });
    const env2 = await second.start({ timeoutMs: 5_000 });
    expect(second.isOwned()).toBe(false);
    expect(env2.FABDESK_FP_PCB_BRIDGE_URL).toBe(`http://127.0.0.1:${port}`);

    // Stopping the non-owning supervisor must NOT kill the bridge!
    await second.stop();
    expect(await probeBridgeHealth(`http://127.0.0.1:${port}`)).not.toBeNull();

    // Stopping the owning supervisor stops the bridge and removes the owned socket directory.
    await supervisor.stop();
    expect(await probeBridgeHealth(`http://127.0.0.1:${port}`)).toBeNull();
    expect(existsSync(sockDir)).toBe(false);
  }, 30_000);

  test("handles occupied port with incompatible bridge: fails closed on fixedUrl, reallocates port when unfixed", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "fabdesk-bridge-port-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    const occupied = await startFakeBridge({
      name: "@fp-pcb/bridge",
      runtimeId: "other-runtime-id",
      ownerPid: 999999,
      kicadCli: "/other/kicad-cli",
      workspaceRoot: "/other/ws",
    });

    // 1. fixedUrl=true fails closed on identity mismatch.
    const fixedCmd = buildCombinedBridgeCommand({
      executable: process.execPath,
      executableArgs: ["run", CORE_MAIN],
      cwd: workspace,
      kicadCli: "/nonexistent/kicad-cli",
      workspaceRoot: workspace,
      url: occupied.url,
      fixedUrl: true,
      runtimeId: "rt-fixed-test",
    });
    const fixedSup = new PcbSupervisor(fixedCmd);
    await expect(fixedSup.start({ timeoutMs: 5_000 })).rejects.toThrow(/identity mismatch/i);

    // 2. fixedUrl=false reallocates a fresh loopback port and starts cleanly.
    const flexCmd = buildCombinedBridgeCommand({
      executable: process.execPath,
      executableArgs: ["run", CORE_MAIN],
      cwd: workspace,
      kicadCli: "/nonexistent/kicad-cli",
      workspaceRoot: workspace,
      url: occupied.url,
      fixedUrl: false,
      runtimeId: "rt-flex-test",
    });
    const flexSup = new PcbSupervisor(flexCmd);
    cleanups.push(() => flexSup.stop());
    const env = await flexSup.start({ timeoutMs: 15_000 });
    expect(env.FABDESK_FP_PCB_BRIDGE_URL).not.toBe(occupied.url);
    const health = await probeBridgeHealth(env.FABDESK_FP_PCB_BRIDGE_URL!);
    expect(health?.runtimeId).toBe("rt-flex-test");
  }, 30_000);

  test("cancellation via AbortSignal stops half-started child and cleans up owned socket directory", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "fabdesk-bridge-cancel-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    const port = await availableLoopbackPort();
    // Spawn a process that sleeps and never serves /health, then abort during readiness polling.
    const cmd = buildCombinedBridgeCommand({
      executable: process.execPath,
      executableArgs: ["-e", "setInterval(() => {}, 1000)"],
      cwd: workspace,
      kicadCli: "/nonexistent/kicad-cli",
      workspaceRoot: workspace,
      url: `http://127.0.0.1:${port}`,
      fixedUrl: true,
      runtimeId: "rt-cancel-test",
    });
    // Override args so it runs the sleep loop directly instead of `bridge`.
    cmd.args = ["-e", "setInterval(() => {}, 1000)"];
    const sup = new PcbSupervisor(cmd);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 250);
    await expect(sup.start({ signal: ac.signal, timeoutMs: 10_000 })).rejects.toThrow(/cancelled/i);
    expect(sup.isOwned()).toBe(false);
    expect(existsSync(cmd.env.KICAD_SOCKET_DIR!)).toBe(false);
  }, 15_000);

  test("double-supervisor guard refuses starting a second supervisor for the same runtime", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "fabdesk-bridge-double-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    const port = await availableLoopbackPort();
    const savedSup = process.env["FABDESK_BRIDGE_SUPERVISED_BY"];
    const savedRt = process.env["FABDESK_RUNTIME_ID"];
    process.env["FABDESK_BRIDGE_SUPERVISED_BY"] = "desktop";
    process.env["FABDESK_RUNTIME_ID"] = "rt-double-guard";
    cleanups.push(async () => {
      if (savedSup === undefined) delete process.env["FABDESK_BRIDGE_SUPERVISED_BY"];
      else process.env["FABDESK_BRIDGE_SUPERVISED_BY"] = savedSup;
      if (savedRt === undefined) delete process.env["FABDESK_RUNTIME_ID"];
      else process.env["FABDESK_RUNTIME_ID"] = savedRt;
    });

    const cmd = buildCombinedBridgeCommand({
      executable: process.execPath,
      executableArgs: ["run", CORE_MAIN],
      cwd: workspace,
      kicadCli: "/nonexistent/kicad-cli",
      workspaceRoot: workspace,
      url: `http://127.0.0.1:${port}`,
      fixedUrl: true,
      runtimeId: "rt-double-guard",
    });
    const sup = new PcbSupervisor(cmd);
    await expect(sup.start({ timeoutMs: 3_000 })).rejects.toThrow(/already supervised by desktop/i);
  });

  test("resolvePcbBackend supports combined subcommand mode and preserves separate-bridge rollback switch", async () => {
    const resources = await mkdtemp(join(tmpdir(), "fabdesk-pcb-rollback-"));
    cleanups.push(() => rm(resources, { recursive: true, force: true }));
    const pcb = join(resources, "pcb");
    for (const dir of [
      join(pcb, "bin"),
      join(pcb, "kicad", "bin"),
      join(pcb, "kicad", "share", "kicad"),
      join(pcb, "libraries", "footprints"),
      join(pcb, "libraries", "symbols"),
    ]) {
      await mkdir(dir, { recursive: true });
    }
    const coreBin = join(resources, "fabdesk-core");
    const sepBin = join(pcb, "bin", "fp-pcb-bridge");
    await writeFile(coreBin, "core-binary");
    await writeFile(sepBin, "bridge-binary");
    await writeFile(join(pcb, "kicad", "bin", "kicad-cli"), "kicad");
    await writeFile(
      join(pcb, "bundle.json"),
      JSON.stringify({
        format: 1,
        target: "linux-x64",
        bridge: "bin/fp-pcb-bridge",
        kicadCli: "kicad/bin/kicad-cli",
        footprints: "libraries/footprints",
        symbols: "libraries/symbols",
      }),
    );

    // Subcommand mode selects combined `fabdesk-core bridge --parent-pid ...`.
    const unified = resolvePcbBackend({
      packaged: true,
      resourcesPath: resources,
      coreExecutable: coreBin,
      supervisedBy: "desktop",
      env: { FABDESK_PCB_BRIDGE_MODE: "subcommand" },
    })!;
    expect(unified.bridgeMode).toBe("subcommand");
    expect(unified.command).toBe(coreBin);
    expect(unified.args.slice(0, 2)).toEqual(["bridge", "--parent-pid"]);
    expect(corePcbEnvironment(unified).FABDESK_BRIDGE_SUPERVISED_BY).toBe("desktop");

    // Rollback switch forces separate fp-pcb-bridge even when FABDESK_PCB_BRIDGE_MODE=subcommand.
    const rollback = resolvePcbBackend({
      packaged: true,
      resourcesPath: resources,
      coreExecutable: coreBin,
      env: { FABDESK_PCB_BRIDGE_MODE: "subcommand", FABDESK_SEPARATE_PCB_BRIDGE: "1" },
    })!;
    expect(rollback.bridgeMode).toBe("separate");
    expect(rollback.command).toBe(sepBin);
    expect(rollback.args).toEqual([]);
  });

  test("P0/P1: repeated start() preserves ownership, restart recreates socket dir, stop() drains in-flight start(), and spawn errors fail fast", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "fabdesk-bridge-lifecycle-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    const port = await availableLoopbackPort();
    const cmd = buildCombinedBridgeCommand({
      executable: process.execPath,
      executableArgs: ["run", CORE_MAIN],
      cwd: workspace,
      kicadCli: "/nonexistent/kicad-cli",
      workspaceRoot: workspace,
      url: `http://127.0.0.1:${port}`,
      fixedUrl: true,
      runtimeId: "rt-repeat-start",
    });

    const sup = new PcbSupervisor(cmd);
    cleanups.push(() => sup.stop());

    // 1. Repeated start() on the same supervisor must preserve ownership.
    await sup.start({ timeoutMs: 15_000 });
    expect(sup.isOwned()).toBe(true);
    const sockDir1 = cmd.env.KICAD_SOCKET_DIR!;
    expect(existsSync(sockDir1)).toBe(true);

    await sup.start({ timeoutMs: 5_000 });
    expect(sup.isOwned()).toBe(true);

    // Stopping must terminate the owned bridge and remove sockDir1.
    await sup.stop();
    expect(sup.isOwned()).toBe(false);
    expect(await probeBridgeHealth(`http://127.0.0.1:${port}`)).toBeNull();
    expect(existsSync(sockDir1)).toBe(false);
    expect(cmd.env.KICAD_SOCKET_DIR).toBeUndefined();

    // 2. Restarting after stop() must allocate a fresh existing socket directory.
    await sup.start({ timeoutMs: 15_000 });
    expect(sup.isOwned()).toBe(true);
    const sockDir2 = cmd.env.KICAD_SOCKET_DIR!;
    expect(sockDir2).toBeTruthy();
    expect(sockDir2).not.toBe(sockDir1);
    expect(existsSync(sockDir2)).toBe(true);
    await sup.stop();
    expect(existsSync(sockDir2)).toBe(false);

    // 3. Calling stop() immediately after start() cancels and drains pending startup (no leaked child).
    const port2 = await availableLoopbackPort();
    const cmd2 = buildCombinedBridgeCommand({
      executable: process.execPath,
      executableArgs: ["run", CORE_MAIN],
      cwd: workspace,
      kicadCli: "/nonexistent/kicad-cli",
      workspaceRoot: workspace,
      url: `http://127.0.0.1:${port2}`,
      fixedUrl: true,
      runtimeId: "rt-stop-during-start",
    });
    const sup2 = new PcbSupervisor(cmd2);
    const startPromise = sup2.start({ timeoutMs: 15_000 });
    await sup2.stop();
    await expect(startPromise).rejects.toThrow(/cancelled/i);
    await Bun.sleep(200);
    expect(await probeBridgeHealth(`http://127.0.0.1:${port2}`)).toBeNull();

    // 4. Spawn error fails immediately rather than waiting for readiness timeout.
    const badPort = await availableLoopbackPort();
    const badCmd = buildCombinedBridgeCommand({
      executable: "/nonexistent/fabdesk-core-missing",
      cwd: workspace,
      kicadCli: "/nonexistent/kicad-cli",
      workspaceRoot: workspace,
      url: `http://127.0.0.1:${badPort}`,
      fixedUrl: true,
      runtimeId: "rt-bad-spawn",
    });
    const badSup = new PcbSupervisor(badCmd);
    const t0 = Date.now();
    await expect(badSup.start({ timeoutMs: 10_000 })).rejects.toThrow(/failed to spawn/i);
    expect(Date.now() - t0).toBeLessThan(3_000);
  }, 45_000);

  test("P1: unrelated HTTP service occupying port fails clearly on fixedUrl and reallocates when unfixed", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "fabdesk-bridge-404-"));
    cleanups.push(() => rm(workspace, { recursive: true, force: true }));
    const unrelated = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("not found", { status: 404 }),
    });
    cleanups.push(async () => unrelated.stop(true));
    const occupiedUrl = `http://127.0.0.1:${unrelated.port}`;

    // fixedUrl=true fails clearly.
    const fixedSup = new PcbSupervisor(
      buildCombinedBridgeCommand({
        executable: process.execPath,
        executableArgs: ["run", CORE_MAIN],
        cwd: workspace,
        kicadCli: "/nonexistent/kicad-cli",
        workspaceRoot: workspace,
        url: occupiedUrl,
        fixedUrl: true,
        runtimeId: "rt-404-fixed",
      }),
    );
    await expect(fixedSup.start({ timeoutMs: 5_000 })).rejects.toThrow(/already occupied/i);

    // fixedUrl=false reallocates a fresh loopback port and starts cleanly.
    const flexSup = new PcbSupervisor(
      buildCombinedBridgeCommand({
        executable: process.execPath,
        executableArgs: ["run", CORE_MAIN],
        cwd: workspace,
        kicadCli: "/nonexistent/kicad-cli",
        workspaceRoot: workspace,
        url: occupiedUrl,
        fixedUrl: false,
        runtimeId: "rt-404-flex",
      }),
    );
    cleanups.push(() => flexSup.stop());
    const env = await flexSup.start({ timeoutMs: 15_000 });
    expect(env.FABDESK_FP_PCB_BRIDGE_URL).not.toBe(occupiedUrl);
    const health = await probeBridgeHealth(env.FABDESK_FP_PCB_BRIDGE_URL!);
    expect(health?.runtimeId).toBe("rt-404-flex");
  }, 30_000);

  test.skipIf(!existsSync(BUNDLED_KICAD_10_99))(
    "P1: standalone MCP lazily launches combined bridge on live inspection (not on status) and cleans it up on close",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "fabdesk-standalone-lazy-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const projDir = join(root, "project");
      const homeDir = join(root, "home");
      await mkdir(projDir, { recursive: true });
      const board = join(projDir, "board.kicad_pcb");
      await copyFile(REFERENCE_PCB, board);

      const env: Record<string, string> = {
        ...(process.env as Record<string, string>),
        FABDESK_LOG_LEVEL: "error",
        FABDESK_NONINTERACTIVE: "1",
        KICAD_CLI: BUNDLED_KICAD_10_99,
        LD_LIBRARY_PATH: [BUNDLED_KICAD_LIB, process.env["LD_LIBRARY_PATH"]].filter(Boolean).join(":"),
      };
      delete env["FABDESK_FP_PCB_BRIDGE_URL"];
      delete env["FABDESK_BRIDGE_SUPERVISED_BY"];
      delete env["FABDESK_DISABLE_KICAD_CLI"];
      delete env["FABDESK_FP_PCB_BUNDLE"];

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["run", CORE_MAIN, "mcp", "--standalone", "--data-dir", homeDir, "--project", board],
        env,
        stderr: "ignore",
      });
      const client = new Client({ name: "lazy-bridge-test", version: "0" }, {});
      await client.connect(transport);

      let bridgeUrl: string | undefined;
      try {
        // 1. fabplane_status must NOT launch the bridge lazily.
        const beforeStatus = (await client.callTool({ name: "fabplane_status", arguments: {} }))
          .structuredContent as Record<string, any>;
        expect(beforeStatus["capabilities"]["kicadCli"]["bridgeCompatible"]).toBe(true);
        expect(beforeStatus["capabilities"]["pcbBridge"]["state"]).toBe("stopped");

        // 2. Live engineering inspection (pcb_inspect with unrouted) lazily launches the combined bridge.
        const inspected = await client.callTool({
          name: "pcb_inspect",
          arguments: { kinds: ["components", "unrouted"] },
        });
        expect(inspected.isError).toBeFalsy();
        const data = inspected.structuredContent as Record<string, any>;
        expect(data["reader"]).toBe("bridge");
        expect(data["unavailable"]?.["unrouted"]).toBeUndefined();

        // 3. Status now reports the running bridge URL.
        const afterStatus = (await client.callTool({ name: "fabplane_status", arguments: {} }))
          .structuredContent as Record<string, any>;
        expect(afterStatus["capabilities"]["pcbBridge"]["state"]).toBe("ready");
        bridgeUrl = afterStatus["capabilities"]["pcbBridge"]["url"];
        expect(bridgeUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect(await probeBridgeHealth(bridgeUrl!)).not.toBeNull();
      } finally {
        await client.close();
      }

      // 4. Closing the standalone MCP session cleans up the owned combined bridge.
      expect(bridgeUrl).toBeTruthy();
      let stillAlive = true;
      for (let i = 0; i < 40; i++) {
        if ((await probeBridgeHealth(bridgeUrl!)) === null) {
          stillAlive = false;
          break;
        }
        await Bun.sleep(100);
      }
      expect(stillAlive).toBe(false);
    },
    60_000,
  );

  test.skipIf(!existsSync(BUNDLED_KICAD_10_99))(
    "P0: concurrent standalone MCP client with KiCad disabled never attaches to another standalone client's bridge",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "fabdesk-standalone-iso-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
      const projA = join(root, "proj-a");
      const projB = join(root, "proj-b");
      await mkdir(projA, { recursive: true });
      await mkdir(projB, { recursive: true });
      const boardA = join(projA, "board.kicad_pcb");
      const boardB = join(projB, "board.kicad_pcb");
      await copyFile(REFERENCE_PCB, boardA);
      await copyFile(REFERENCE_PCB, boardB);

      const baseEnv: Record<string, string> = {
        ...(process.env as Record<string, string>),
        FABDESK_LOG_LEVEL: "error",
        FABDESK_NONINTERACTIVE: "1",
      };
      delete baseEnv["FABDESK_FP_PCB_BRIDGE_URL"];
      delete baseEnv["FABDESK_BRIDGE_SUPERVISED_BY"];
      delete baseEnv["FABDESK_FP_PCB_BUNDLE"];

      // Client A: KiCad 10.99 enabled (uses its own lazy bridge).
      const envA: Record<string, string> = {
        ...baseEnv,
        KICAD_CLI: BUNDLED_KICAD_10_99,
        LD_LIBRARY_PATH: [BUNDLED_KICAD_LIB, process.env["LD_LIBRARY_PATH"]].filter(Boolean).join(":"),
      };
      delete envA["FABDESK_DISABLE_KICAD_CLI"];

      // Client B: KiCad explicitly disabled, NO FABDESK_FP_PCB_BRIDGE_URL override.
      const envB: Record<string, string> = {
        ...baseEnv,
        FABDESK_DISABLE_KICAD_CLI: "1",
        KICAD_CLI: "/nonexistent/kicad-cli",
        PATH: "/nonexistent",
      };

      const clientA = new Client({ name: "client-a", version: "0" }, {});
      const clientB = new Client({ name: "client-b", version: "0" }, {});
      await clientA.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ["run", CORE_MAIN, "mcp", "--standalone", "--data-dir", join(root, "home-a"), "--project", boardA],
          env: envA,
          stderr: "ignore",
        }),
      );
      await clientB.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ["run", CORE_MAIN, "mcp", "--standalone", "--data-dir", join(root, "home-b"), "--project", boardB],
          env: envB,
          stderr: "ignore",
        }),
      );

      try {
        // Client A starts its own lazy bridge.
        const resA = (
          await clientA.callTool({ name: "pcb_inspect", arguments: { kinds: ["components", "unrouted"] } })
        ).structuredContent as Record<string, any>;
        expect(resA["reader"]).toBe("bridge");

        // While Client A's bridge is running, Client B must report bridge stopped and read from saved file!
        const statusB = (await clientB.callTool({ name: "fabplane_status", arguments: {} }))
          .structuredContent as Record<string, any>;
        expect(statusB["capabilities"]["pcbBridge"]["state"]).toBe("stopped");

        const resB = (
          await clientB.callTool({ name: "pcb_inspect", arguments: { kinds: ["components", "unrouted"] } })
        ).structuredContent as Record<string, any>;
        expect(resB["reader"]).toBe("file");
        expect(resB["unavailable"]["unrouted"]).toBeTruthy();
      } finally {
        await Promise.all([clientA.close(), clientB.close()]);
      }
    },
    60_000,
  );
});

void createServer;
type _Server = Server;
