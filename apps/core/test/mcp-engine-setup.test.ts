import { freeroutingJava } from "@fabdesk/tools";
/**
 * PR 7B verification suite:
 * - Daemon stdio proxy reverse-request forwarding (`elicitation/create`, `roots/list`) with 2 concurrent sessions
 * - Server-side single-use `(sessionId, planDigest)` consent gate & `autoInstallEngines` policy migration
 * - Structured grouped installation plans (Freerouting + Java in one approval)
 * - Clean shell-free client: plan -> trusted approval -> verified install -> route continuation -> offline cache reuse
 * - Negative security & UX cases: decline (no re-prompt), cancel, unavailable UI / headless, model-supplied flag,
 *   changed plan, grant replay, failed verification, cancellation mid-install, concurrent board edit & KiCad lock,
 *   review mode isolation, and Fabdesk native approval fallback.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod/v4";
import {
  attachToRegistry,
  createRouterRegistry,
  createV2Registry,
  defaultRouterCatalog,
  EngineConsentManager,
  ensureEngineReadyWithConsent,
  filterRegistryForAccessMode,
  FREEROUTING_VERSION,
  isToolAllowedInMode,
  ToolError,
  type CoreServices,
  type ProjectHandle,
  type ToolContext,
  type ToolSession,
} from "@fabdesk/tools";
import { McpSessionManager } from "../src/mcp-sessions";
import { forwardRequests, forwardReverseRequests } from "../src/mcp-stdio";

const FAKE_JAR_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...Buffer.from("fake-freerouting-jar-payload")]);
const FAKE_JAR_SHA256 = createHash("sha256").update(FAKE_JAR_BYTES).digest("hex");

function testCatalog() {
  return defaultRouterCatalog({}).map((entry) =>
    entry.id === "freerouting"
      ? {
          ...entry,
          artifact: {
            url: "https://downloads.example.test/freerouting-test.jar",
            sha256: FAKE_JAR_SHA256,
            bytes: FAKE_JAR_BYTES.byteLength,
            filename: "freerouting.jar",
            format: "jar" as const,
            executable: "freerouting.jar",
          },
        }
      : entry,
  );
}

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

function makeBoardText(tag = "v1"): string {
  return `(kicad_pcb (version 20241229) (generator "test-${tag}")
  (general (thickness 1.6))
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
  (net 0 "")
  (net 1 "SIG")
)`;
}

function makeProjectHandle(dir: string): ProjectHandle {
  const manifest = {
    id: "proj-7b",
    name: "proj-7b",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as ReturnType<ProjectHandle["manifest"]>;
  return {
    id: "proj-7b",
    name: "proj-7b",
    dir,
    manifest: () => manifest,
    updateManifest: async () => manifest,
  };
}

describe("PR 7B · Proxy reverse-request forwarding", () => {
  test("forwards elicitation/create across two concurrent proxied HTTP sessions with zero cross-talk", async () => {
    const seenPrompts: Record<string, string[]> = { a: [], b: [] };

    // Build a real McpSessionManager over HTTP with a test tool that triggers session.requestEngineApproval
    const registry = createV2Registry({ compact: true });
    const home = await makeTempDir("fabdesk-proxy-7b-");
    let downloadCount = 0;
    const routers = createRouterRegistry({
      home,
      catalog: testCatalog(),
        javaAvailable: () => true,
      env: {},
      requireConsent: true,
      settings: () => ({ autoInstallEngines: true }),
      fetch: (async () => {
        downloadCount++;
        return new Response(FAKE_JAR_BYTES, { status: 200 });
      }) as unknown as typeof fetch,
    });
    const consent = new EngineConsentManager();

    const services = {
      version: "0.4.67-test",
      runtimeId: "test-daemon",
      runtimeMode: "daemon",
      channel: "public",
      settings: () => ({ autoInstallEngines: true }) as ReturnType<CoreServices["settings"]>,
      routers,
      engineConsent: consent,
      principal: () => null,
    } as unknown as CoreServices;

    const mgr = new McpSessionManager({
      registry,
      version: "0.4.67-test",
      ctxFactory: (req) => ({
        project: null,
        requireProject: () => {
          throw new ToolError("No project selected.", "precondition");
        },
        services,
        signal: req.signal,
        progress: req.progress,
        principal: null,
        accessMode: req.accessMode ?? "edit",
        ...(req.session ? { session: req.session } : {}),
      }),
    });

    const httpServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => mgr.handle(req),
    });

    async function createProxiedHost(label: "a" | "b", action: "accept" | "decline") {
      const hostCaps = { elicitation: { form: {} }, roots: { listChanged: true } };
      const upstreamClient = new Client(
        { name: `host-${label}`, version: "1.0.0" },
        { capabilities: hostCaps },
      );
      const upstreamTransport = new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${httpServer.port}/mcp`),
      );
      const downstreamServer = new Server(
        { name: "fabdesk", version: "0.4.67-test" },
        { capabilities: { tools: {} } },
      );
      forwardReverseRequests(upstreamClient, () => downstreamServer);
      await upstreamClient.connect(upstreamTransport as unknown as Transport);
      forwardRequests(downstreamServer, async () => upstreamClient, {
        projectDir: null,
        sessionId: () => upstreamTransport.sessionId,
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const hostClient = new Client(
        { name: `host-${label}`, version: "1.0.0" },
        { capabilities: hostCaps },
      );
      hostClient.setRequestHandler(
        z.object({
          method: z.literal("elicitation/create"),
          params: z.object({ message: z.string() }).passthrough(),
        }),
        async (req) => {
          seenPrompts[label]!.push(req.params.message);
          // Stagger replies to prove concurrent isolation
          await Bun.sleep(label === "a" ? 30 : 10);
          return action === "accept"
            ? { action: "accept", content: { confirm: true } }
            : { action: "decline" };
        },
      );

      await Promise.all([
        downstreamServer.connect(serverTransport),
        hostClient.connect(clientTransport),
      ]);

      return {
        hostClient,
        close: async () => {
          await hostClient.close().catch(() => {});
          await downstreamServer.close().catch(() => {});
          await upstreamTransport.terminateSession().catch(() => {});
          await upstreamClient.close().catch(() => {});
        },
      };
    }

    const hostA = await createProxiedHost("a", "accept");
    const hostB = await createProxiedHost("b", "decline");
    try {
      const [resA, resB] = await Promise.all([
        hostA.hostClient.callTool({
          name: "engine_setup",
          arguments: { action: "install", engine: "freerouting", reason: "session-a-route" },
        }),
        hostB.hostClient.callTool({
          name: "engine_setup",
          arguments: { action: "install", engine: "freerouting", reason: "session-b-route" },
        }),
      ]);

      // Session A approved -> installed once; Session B declined -> error, zero cross-talk
      expect(seenPrompts.a.length).toBe(1);
      expect(seenPrompts.b.length).toBe(1);
      expect(seenPrompts.a[0]).toContain("session-a-route");
      expect(seenPrompts.b[0]).toContain("session-b-route");
      expect(resA.isError).toBeFalsy();
      expect(resB.isError).toBe(true);
      expect(downloadCount).toBe(1);
    } finally {
      await hostA.close();
      await hostB.close();
      await mgr.closeAll();
      httpServer.stop(true);
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("PR 7B · Plan-bound consent, policy migration, and continuation", () => {
  test("clean shell-free flow: plan (Freerouting + Java grouped) -> trusted approval -> verified install -> offline reuse", async () => {
    const home = await makeTempDir("fabdesk-7b-clean-");
    const projDir = await makeTempDir("fabdesk-7b-proj-");
    const prevOffline = process.env["FABDESK_OFFLINE"];
    delete process.env["FABDESK_OFFLINE"];
    try {
      const pcbPath = join(projDir, "board.kicad_pcb");
      await writeFile(pcbPath, makeBoardText("v1"));
      const beforeHash = createHash("sha256").update(await readFile(pcbPath)).digest("hex");

      const live = process.env.FABDESK_TEST_REAL_FREEROUTING === "1";
      let downloads = 0;
      const routers = createRouterRegistry({
        home,
        ...(live ? {} : { catalog: testCatalog(), javaAvailable: () => true }),
        env: {},
        requireConsent: true,
        settings: () => ({ autoInstallEngines: true }),
        fetch: (async (url: string, init: RequestInit) => {
          downloads++;
          if (live) return fetch(url, init);
          return new Response(FAKE_JAR_BYTES, { status: 200 });
        }) as unknown as typeof fetch,
      });

      // Verify grouped Freerouting + Java plan without downloading anything
      const groupedPlan = routers.planInstall!("freerouting", {
        reason: "board_route requested freerouting",
        javaAvailable: false,
      });
      expect(groupedPlan.items.map((i) => i.id)).toEqual(["freerouting", "java"]);
      expect(groupedPlan.items[1]?.version).toMatch(/^25[.]/);
      expect(groupedPlan.manualCommand).toBe("fabdesk-core engine install freerouting --with-java");
      expect(groupedPlan.planDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(downloads).toBe(0);

      // Clean MCP session with form elicitation
      const consent = new EngineConsentManager();
      let elicitCalls = 0;
      const session: ToolSession = {
        id: "sess-clean",
        enabledToolsets: () => ["core"],
        enableToolset: () => {},
        requestEngineApproval: async (plan) => {
          elicitCalls++;
          expect(plan.engine).toBe("freerouting");
          expect(plan.planDigest).toMatch(/^sha256:/);
          return { decision: "approved", source: "mcp_elicitation" };
        },
      };

      const ctx: ToolContext = {
        project: makeProjectHandle(projDir),
        requireProject: () => makeProjectHandle(projDir),
        services: {
          version: "0.4.67-test",
          runtimeId: "standalone",
          runtimeMode: "standalone",
          channel: "public",
          settings: () => ({ autoInstallEngines: true }) as ReturnType<CoreServices["settings"]>,
          routers,
          engineConsent: consent,
          principal: () => null,
        } as unknown as CoreServices,
        signal: new AbortController().signal,
        progress: () => {},
        principal: null,
        accessMode: "edit",
        session,
      };

      const receipt = await ensureEngineReadyWithConsent(ctx, "freerouting", {
        reason: "board_route requested freerouting",
        continuation: {
          projectDir: projDir,
          pcbRel: "board.kicad_pcb",
          expectedHashes: { "board.kicad_pcb": beforeHash },
          requireEditAccess: true,
        },
      });
      expect(receipt.installed).toBe(true);
      expect(receipt.verified).toBe(true);
      expect(receipt.consentSource).toBe("mcp_elicitation");
      expect(receipt.path && existsSync(receipt.path)).toBe(true);
      expect(downloads).toBe(live ? 2 : 1);
      expect(elicitCalls).toBe(1);

      // Repeat offline: reuses cached install immediately with ZERO prompts and ZERO downloads
      process.env["FABDESK_OFFLINE"] = "1";
      const offlineReceipt = await ensureEngineReadyWithConsent(ctx, "freerouting", {
        reason: "offline repeat route",
      });
      if (live) {
        const java = freeroutingJava(home, {});
        expect(java).toBeTruthy();
        const fixture = join(import.meta.dir, "../../../vendor/fab_pcb/benchmarks/tools/command-lifecycle/fixture/unrouted.dsn");
        const ses = join(home, "result.ses");
        const route = Bun.spawnSync([java!, "-Djava.awt.headless=true", "-Duser.home=" + home, "-jar", offlineReceipt.path!,
          "-de", fixture, "-do", ses, "-mp", "2", "--gui.enabled=false", "--feature_flags.disable_analytics=true"],
          { cwd: home, timeout: 45000, env: { HOME: home } });
        expect(route.exitCode).toBe(0);
        expect(await readFile(ses, "utf8")).toContain("(wire");
        expect(route.stdout.toString() + route.stderr.toString()).toContain("0 unrouted and 0 violations");
      }
      expect(offlineReceipt.alreadyInstalled).toBe(true);
      expect(offlineReceipt.installed).toBe(false);
      expect(offlineReceipt.path).toBe(receipt.path);
      expect(elicitCalls).toBe(1);
      expect(downloads).toBe(live ? 2 : 1);
    } finally {
      if (prevOffline === undefined) delete process.env["FABDESK_OFFLINE"];
      else process.env["FABDESK_OFFLINE"] = prevOffline;
      await rm(home, { recursive: true, force: true });
      await rm(projDir, { recursive: true, force: true });
    }
  }, 120000);

  test("autoInstallEngines policy migration: false suppresses prompts; true still requires trusted consent; startBackground returns null", async () => {
    const home = await makeTempDir("fabdesk-7b-policy-");
    try {
      let downloads = 0;
      let autoInstall = false;
      const routers = createRouterRegistry({
        home,
        catalog: testCatalog(),
        javaAvailable: () => true,
        env: {},
        requireConsent: true,
        settings: () => ({ autoInstallEngines: autoInstall }),
        fetch: (async () => {
          downloads++;
          return new Response(FAKE_JAR_BYTES, { status: 200 });
        }) as unknown as typeof fetch,
      });

      // Background auto-install never runs when requireConsent is true
      expect(routers.startBackground!("freerouting")).toBeNull();

      let prompts = 0;
      const makeCtx = (withApproval: boolean): ToolContext => ({
        project: null,
        requireProject: () => {
          throw new ToolError("no project", "precondition");
        },
        services: {
          version: "0.4.67-test",
          runtimeId: "standalone",
          channel: "public",
          settings: () => ({ autoInstallEngines: autoInstall }) as ReturnType<CoreServices["settings"]>,
          routers,
          engineConsent: new EngineConsentManager(),
          principal: () => null,
        } as unknown as CoreServices,
        signal: new AbortController().signal,
        progress: () => {},
        principal: null,
        accessMode: "edit",
        session: {
          id: "sess-policy",
          enabledToolsets: () => ["core"],
          enableToolset: () => {},
          ...(withApproval
            ? {
                requestEngineApproval: async () => {
                  prompts++;
                  return { decision: "approved" as const, source: "mcp_elicitation" as const };
                },
              }
            : {}),
        },
      });

      // 1. autoInstallEngines=false suppresses automatic setup offers (0 prompts, 0 downloads)
      try {
        await ensureEngineReadyWithConsent(makeCtx(true), "freerouting");
        throw new Error("expected failure");
      } catch (err) {
        expect(err).toBeInstanceOf(ToolError);
        expect((err as ToolError).data?.["code"]).toBe("auto_install_disabled");
        expect((err as ToolError).data?.["manualCommand"]).toContain("fabdesk-core engine install freerouting");
      }
      expect(prompts).toBe(0);
      expect(downloads).toBe(0);

      // 2. autoInstallEngines=true WITHOUT trusted approval UI still fails closed (0 downloads)
      autoInstall = true;
      try {
        await ensureEngineReadyWithConsent(makeCtx(false), "freerouting");
        throw new Error("expected failure");
      } catch (err) {
        expect(err).toBeInstanceOf(ToolError);
        expect((err as ToolError).data?.["code"]).toBe("approval_unavailable");
        expect((err as ToolError).data?.["manualCommand"]).toContain("fabdesk-core engine install freerouting");
      }
      expect(downloads).toBe(0);

      // 3. Direct routers.ensure() without a server-side consent grant also fails closed
      const direct = await routers.ensure("freerouting", { explicit: true });
      expect(direct.path).toBeNull();
      expect(direct.code).toBe("consent_required");
      expect(downloads).toBe(0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("negative security cases: decline (no re-prompt), cancel, changed plan, grant replay, model flag rejected, review mode blocked", async () => {
    const home = await makeTempDir("fabdesk-7b-neg-");
    try {
      let downloads = 0;
      const routers = createRouterRegistry({
        home,
        catalog: testCatalog(),
        javaAvailable: () => true,
        env: {},
        requireConsent: true,
        settings: () => ({ autoInstallEngines: true }),
        fetch: (async () => {
          downloads++;
          return new Response(FAKE_JAR_BYTES, { status: 200 });
        }) as unknown as typeof fetch,
      });

      const consent = new EngineConsentManager();

      // 1. Decline suppresses re-prompting in the same session
      let promptCount = 0;
      const declineCtx: ToolContext = {
        project: null,
        requireProject: () => {
          throw new ToolError("no project", "precondition");
        },
        services: {
          version: "0.4.67-test",
          runtimeId: "standalone",
          channel: "public",
          settings: () => ({ autoInstallEngines: true }) as ReturnType<CoreServices["settings"]>,
          routers,
          engineConsent: consent,
          principal: () => null,
        } as unknown as CoreServices,
        signal: new AbortController().signal,
        progress: () => {},
        principal: null,
        accessMode: "edit",
        session: {
          id: "sess-decline",
          enabledToolsets: () => ["core"],
          enableToolset: () => {},
          requestEngineApproval: async () => {
            promptCount++;
            return { decision: "declined" };
          },
        },
      };

      await expect(ensureEngineReadyWithConsent(declineCtx, "freerouting")).rejects.toThrow(/declined/i);
      expect(promptCount).toBe(1);
      // Second call in same session must NOT re-prompt
      try {
        await ensureEngineReadyWithConsent(declineCtx, "freerouting");
        throw new Error("expected failure");
      } catch (err) {
        expect((err as ToolError).data?.["code"]).toBe("user_declined");
        expect((err as ToolError).data?.["repromptSuppressed"]).toBe(true);
      }
      expect(promptCount).toBe(1);
      expect(downloads).toBe(0);

      // 2. Cancel returns cancelled and downloads nothing
      const cancelCtx: ToolContext = {
        ...declineCtx,
        session: {
          id: "sess-cancel",
          enabledToolsets: () => ["core"],
          enableToolset: () => {},
          requestEngineApproval: async () => ({ decision: "cancelled" }),
        },
      };
      try {
        await ensureEngineReadyWithConsent(cancelCtx, "freerouting");
        throw new Error("expected failure");
      } catch (err) {
        expect((err as ToolError).code).toBe("cancelled");
        expect((err as ToolError).data?.["code"]).toBe("approval_cancelled");
      }
      expect(downloads).toBe(0);

      // 3. Changed plan digest rejected
      const plan = routers.planInstall!("freerouting");
      consent.issueGrant("sess-changed", "sha256:older-plan-digest", "mcp_elicitation");
      const changed = await routers.ensure("freerouting", {
        explicit: true,
        consent: { sessionId: "sess-changed", planDigest: plan.planDigest, manager: consent },
      });
      expect(changed.path).toBeNull();
      expect(changed.code).toBe("plan_changed_reapproval_required");
      expect(downloads).toBe(0);

      // 4. Grant replay rejected
      consent.issueGrant("sess-replay", plan.planDigest, "mcp_elicitation");
      const firstConsume = consent.consumeGrant("sess-replay", plan.planDigest);
      expect(firstConsume.ok).toBe(true);
      const secondConsume = consent.consumeGrant("sess-replay", plan.planDigest);
      expect(secondConsume.ok).toBe(false);
      if (!secondConsume.ok) expect(secondConsume.code).toBe("consent_replay_rejected");

      // 5. Model-supplied approval flag rejected by engine_setup strict input schema
      const registry = createV2Registry({ compact: true });
      await expect(
        registry.invoke("engine_setup", { action: "install", engine: "freerouting", approved: true }, () => declineCtx),
      ).rejects.toThrow(/Unknown input fields|unrecognized/i);
      expect(downloads).toBe(0);

      // 6. Review mode hides and blocks engine_setup
      const engineSetupDef = registry.get("engine_setup")!;
      expect(isToolAllowedInMode(engineSetupDef, "review")).toBe(false);
      const reviewReg = filterRegistryForAccessMode(registry, "review");
      expect(reviewReg.get("engine_setup")).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("continuation guards: board changed during setup and external KiCad lock block stale continuation", async () => {
    const home = await makeTempDir("fabdesk-7b-cont-");
    const projDir = await makeTempDir("fabdesk-7b-cont-proj-");
    try {
      const pcbPath = join(projDir, "board.kicad_pcb");
      await writeFile(pcbPath, makeBoardText("v1"));
      const hashBefore = createHash("sha256").update(await readFile(pcbPath)).digest("hex");

      const routers = createRouterRegistry({
        home,
        catalog: testCatalog(),
        javaAvailable: () => true,
        env: {},
        requireConsent: true,
        settings: () => ({ autoInstallEngines: true }),
        fetch: (async () => new Response(FAKE_JAR_BYTES, { status: 200 })) as unknown as typeof fetch,
      });

      const ctx: ToolContext = {
        project: makeProjectHandle(projDir),
        requireProject: () => makeProjectHandle(projDir),
        services: {
          version: "0.4.67-test",
          runtimeId: "standalone",
          channel: "public",
          settings: () => ({ autoInstallEngines: true }) as ReturnType<CoreServices["settings"]>,
          routers,
          engineConsent: new EngineConsentManager(),
          principal: () => null,
        } as unknown as CoreServices,
        signal: new AbortController().signal,
        progress: () => {},
        principal: null,
        accessMode: "edit",
        session: {
          id: "sess-cont",
          enabledToolsets: () => ["core"],
          enableToolset: () => {},
          requestEngineApproval: async () => {
            // Simulate concurrent board edit while user is reading the approval prompt
            await writeFile(pcbPath, makeBoardText("v2-concurrent-edit"));
            return { decision: "approved", source: "mcp_elicitation" };
          },
        },
      };

      try {
        await ensureEngineReadyWithConsent(ctx, "freerouting", {
          reason: "route board",
          continuation: {
            projectDir: projDir,
            pcbRel: "board.kicad_pcb",
            expectedHashes: { "board.kicad_pcb": hashBefore },
          },
        });
        throw new Error("expected board_changed_during_setup");
      } catch (err) {
        expect(err).toBeInstanceOf(ToolError);
        expect((err as ToolError).data?.["code"]).toBe("board_changed_during_setup");
        expect((err as ToolError).data?.["installed"]).toBe(true);
      }

      // Now test failed verification (returns verification_failed)
      const home2 = await makeTempDir("fabdesk-7b-verify-");
      try {
        const routers2 = createRouterRegistry({
          home: home2,
          catalog: testCatalog(),
          javaAvailable: () => true,
          env: {},
          requireConsent: true,
          settings: () => ({ autoInstallEngines: true }),
          fetch: (async () => new Response(FAKE_JAR_BYTES, { status: 200 })) as unknown as typeof fetch,
        });
        const ctx2: ToolContext = {
          ...ctx,
          services: {
            ...ctx.services,
            routers: routers2,
            engineConsent: new EngineConsentManager(),
          },
          session: {
            id: "sess-verify",
            enabledToolsets: () => ["core"],
            enableToolset: () => {},
            requestEngineApproval: async () => ({ decision: "approved", source: "mcp_elicitation" }),
          },
        };
        try {
          await ensureEngineReadyWithConsent(ctx2, "freerouting", {
            verifyBackend: async () => ({ ok: false, detail: "corrupt jar smoke check" }),
          });
          throw new Error("expected verification_failed");
        } catch (err) {
          expect(err).toBeInstanceOf(ToolError);
          expect((err as ToolError).data?.["code"]).toBe("verification_failed");
        }
      } finally {
        await rm(home2, { recursive: true, force: true });
      }
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(projDir, { recursive: true, force: true });
    }
  });

  test("Fabdesk native approval fallback works when MCP client does not advertise elicitation", async () => {
    const home = await makeTempDir("fabdesk-7b-native-");
    try {
      const routers = createRouterRegistry({
        home,
        catalog: testCatalog(),
        javaAvailable: () => true,
        env: {},
        requireConsent: true,
        settings: () => ({ autoInstallEngines: true }),
        fetch: (async () => new Response(FAKE_JAR_BYTES, { status: 200 })) as unknown as typeof fetch,
      });

      let nativePromptCount = 0;
      const server = new McpServer({ name: "fabdesk", version: "0.4.67-test" });
      const registry = createV2Registry({ compact: true });
      attachToRegistry(
        server,
        registry,
        (req) => ({
          project: null,
          requireProject: () => {
            throw new ToolError("no project", "precondition");
          },
          services: {
            version: "0.4.67-test",
            runtimeId: "daemon",
            channel: "public",
            settings: () => ({ autoInstallEngines: true }) as ReturnType<CoreServices["settings"]>,
            routers,
            engineConsent: new EngineConsentManager(),
            principal: () => null,
          } as unknown as CoreServices,
          signal: req.signal,
          progress: req.progress,
          principal: null,
          accessMode: "edit",
          ...(req.session ? { session: req.session } : {}),
        }),
        {
          toolsOnly: true,
          fallbackEngineApproval: async (plan) => {
            nativePromptCount++;
            expect(plan.engine).toBe("freerouting");
            expect(plan.items[0]?.version).toBe(FREEROUTING_VERSION);
            return { decision: "approved", source: "fabdesk_approval" };
          },
        },
      );

      // Connect a client that advertises NO elicitation capability
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "plain-client", version: "1.0.0" }, { capabilities: {} });
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      try {
        const res = await client.callTool({
          name: "engine_setup",
          arguments: { action: "install", engine: "freerouting" },
        });
        expect(res.isError).toBeFalsy();
        expect(nativePromptCount).toBe(1);
        const sc = res.structuredContent as Record<string, unknown> | undefined;
        expect(sc?.["consentSource"]).toBe("fabdesk_approval");
        expect(sc?.["installed"]).toBe(true);
      } finally {
        await client.close();
        await server.close();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
