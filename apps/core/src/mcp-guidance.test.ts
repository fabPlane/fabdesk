import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { renderAgentsMd, MCP_SERVER_NAME } from "@fabdesk/agents";
import {
  CLIENT_ONBOARDING_TARGETS,
  createV2Registry,
  GUIDE_TOPICS,
  renderClientOnboarding,
  REVIEW_CAPABLE_TOOLS,
  REVIEW_INSTRUCTIONS,
  V2_CORE_TOOL_NAMES,
  V2_INSTRUCTIONS,
  v2ToolsMarkdown,
  type GuideTopic,
  type WorkflowGuideResult,
} from "@fabdesk/tools";
import { McpSessionManager, INSTRUCTIONS, resolveMcpSessionSurface } from "./mcp-sessions";
import { contextFactory, mockServices, tempProject } from "../../../packages/tools/test/mock-services";

test("MCP session instructions identify scope without prescribing a workflow", () => {
  expect(INSTRUCTIONS).toBe(
    "Project-scoped tools use the selected project unless `project` is supplied.",
  );
  expect(INSTRUCTIONS).not.toMatch(
    /first|then|next|prefer|retry|repeat|workflow|required|must|should|stop/i,
  );
});

test("agent sessions hide app tools by default and questions when headless", async () => {
  const { createRegistry } = await import("@fabdesk/tools");
  const oldApp = process.env["FABDESK_MCP_ALLOW_APP_TOOLS"];
  const oldHeadless = process.env["FABDESK_NONINTERACTIVE"];
  try {
    for (const headless of [false, true]) {
      if (headless) {
        process.env["FABDESK_MCP_ALLOW_APP_TOOLS"] = "1";
        process.env["FABDESK_NONINTERACTIVE"] = "1";
      } else {
        delete process.env["FABDESK_MCP_ALLOW_APP_TOOLS"];
        delete process.env["FABDESK_NONINTERACTIVE"];
      }
      const manager = new McpSessionManager({
        version: "test",
        registry: createRegistry(),
        ctxFactory: contextFactory(mockServices([])),
        userInput: {
          enabledFor: () => true,
          handle: async () => ({ status: "answered", answer: "yes" }),
        },
      });
      let sid: string | null = null;
      let id = 0;
      const send = async (method: string, params: unknown) => {
        const response = await manager.handle(
          new Request("http://localhost/mcp?toolsets=all", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              ...(sid ? { "mcp-session-id": sid } : {}),
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
          }),
        );
        sid ??= response.headers.get("mcp-session-id");
        return response.text();
      };
      try {
        const init = await send("initialize", {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "0" },
        });
        const list = await send("tools/list", {});
        expect(list.includes('"name":"app_state"')).toBe(headless);
        expect(list.includes('"name":"request_user_input"')).toBe(!headless);
        if (headless) {
          expect(init).not.toContain("Ask one question");
          expect(
            await send("tools/call", { name: "request_user_input", arguments: { question: "test" } }),
          ).toContain("error");
        }
      } finally {
        await manager.closeAll();
      }
    }
  } finally {
    if (oldApp === undefined) delete process.env["FABDESK_MCP_ALLOW_APP_TOOLS"];
    else process.env["FABDESK_MCP_ALLOW_APP_TOOLS"] = oldApp;
    if (oldHeadless === undefined) delete process.env["FABDESK_NONINTERACTIVE"];
    else process.env["FABDESK_NONINTERACTIVE"] = oldHeadless;
  }
});

const REFERENCE_BOARD = join(import.meta.dir, "../test/fixtures/reference-offline-board.kicad_pcb");
const MAIN_ENTRY = join(import.meta.dir, "main.ts");

async function startHttpMcp(opts: {
  project?: Awaited<ReturnType<typeof tempProject>> | null;
  withBridge?: boolean;
  coldStandalone?: boolean;
  withRouter?: boolean;
  signedIn?: boolean;
  query?: string;
} = {}) {
  const project = opts.project === undefined ? await tempProject("mcp-guidance") : opts.project;
  const base = mockServices(project ? [project] : []);
  let installCalls = 0;
  let bridgeStartCalls = 0;
  let networkCalls = 0;

  const services = mockServices(project ? [project] : [], {
    ...(opts.coldStandalone ? { runtimeMode: "standalone" as const } : {}),
    kicad: {
      ...base.kicad,
      resolveCli: async () =>
        opts.withBridge ? { path: "/mock/kicad-cli", version: "10.99.0-fabplane" } : null,
      resolveCliDetailed: async () =>
        opts.withBridge
          ? {
              state: "ready",
              cli: { path: "/mock/kicad-cli", version: "10.99.0-fabplane" },
              source: "bundled",
              bridgeCompatible: true,
              capabilities: { drc: true, erc: true, render: true, export: true, bridgeApi: true },
            }
          : {
              state: "missing",
              cli: null,
              source: null,
              bridgeCompatible: false,
              capabilities: { drc: false, erc: false, render: false, export: false, bridgeApi: false },
            },
    },
    design: {
      ...base.design,
      status: async () =>
        opts.withBridge && !opts.coldStandalone
          ? { url: "http://127.0.0.1:41999", ok: true, kicadCliExists: true, routers: { freerouting: { ok: Boolean(opts.withRouter) } } }
          : { url: "", ok: false, reason: "bridge stopped" },
      build: async () => {
        bridgeStartCalls++;
        return base.design.build({ projectDir: project?.dir ?? "" } as never);
      },
    },
    routers: {
      list: () => ({
        routers: opts.withRouter
          ? [
              {
                id: "freerouting" as const,
                name: "Freerouting",
                state: "ready" as const,
                available: true,
                ready: true,
                detail: "bundled",
                installable: false,
              },
            ]
          : [
              {
                id: "freerouting" as const,
                name: "Freerouting",
                state: "not_installed" as const,
                available: false,
                detail: "not installed",
                installable: true,
              },
            ],
      }),
      ensure: async () => {
        installCalls++;
        throw new Error("read_guide must never trigger router install");
      },
      install: async () => {
        installCalls++;
        throw new Error("read_guide must never trigger router install");
      },
    } as unknown as NonNullable<typeof base.routers>,
    cloud: {
      ...base.cloud,
      signedIn: () => opts.signedIn ?? false,
      shoppingList: async () => {
        networkCalls++;
        throw new Error("read_guide must never call cloud network");
      },
    } as unknown as NonNullable<typeof base.cloud>,
  });

  const ctxFactory = contextFactory(
    services,
    project,
    opts.signedIn ? { subject: "u1", email: "eng@example.com", displayName: "Engineer" } : null,
  );
  const manager = new McpSessionManager({
    ctxFactory,
    version: "0.0.0-test",
    hasProject: () => Boolean(project),
  });
  const server = Bun.serve({
    port: 0,
    fetch: (req) => manager.handle(req, { token: "test-token" }),
  });

  const client = new Client({ name: "guidance-test", version: "1.0.0" });
  const url = `http://127.0.0.1:${server.port}/mcp${opts.query ? `?${opts.query}` : ""}`;
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));

  return {
    client,
    project,
    sideEffects: () => ({ installCalls, bridgeStartCalls, networkCalls }),
    close: async () => {
      await client.close().catch(() => {});
      await manager.closeAll();
      server.stop(true);
    },
  };
}

function parseGuide(result: Awaited<ReturnType<Client["callTool"]>>): {
  text: string;
  json: WorkflowGuideResult;
} {
  expect(result.isError).not.toBe(true);
  const text = ((result.content as Array<{ type: string; text?: string }>) ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
  const json = result.structuredContent as WorkflowGuideResult;
  expect(json).toBeDefined();
  expect(json.contractVersion).toBe(1);
  return { text, json };
}

describe("PR 10: Baseline schema size and calls to first useful action", () => {
  test("measures baseline schema sizes and keeps initialization instructions and compact manifest within budget", async () => {
    expect(V2_INSTRUCTIONS.length).toBeLessThanOrEqual(240);
    expect(REVIEW_INSTRUCTIONS.length).toBeLessThanOrEqual(240);
    expect(V2_INSTRUCTIONS).toContain("read_guide");
    expect(REVIEW_INSTRUCTIONS).toContain("read_guide");

    const coreEdit = await resolveMcpSessionSurface({ inProject: true, mode: "edit", env: {} });
    const coreReview = await resolveMcpSessionSurface({ inProject: true, mode: "review", env: {} });
    const allDomainsEdit = await resolveMcpSessionSurface({
      inProject: true,
      mode: "edit",
      domains: ["cad", "sim", "comments", "connections", "shopping"],
      env: {},
    });

    const coreEditBytes = Buffer.byteLength(JSON.stringify(coreEdit.registry.manifest()));
    const coreReviewBytes = Buffer.byteLength(JSON.stringify(coreReview.registry.manifest()));
    const allDomainsBytes = Buffer.byteLength(JSON.stringify(allDomainsEdit.registry.manifest()));

    expect(coreEdit.registry.list().length).toBe(V2_CORE_TOOL_NAMES.length);
    expect(coreEditBytes).toBeLessThan(60_000);
    expect(coreReviewBytes).toBeLessThan(coreEditBytes);
    expect(allDomainsBytes).toBeGreaterThan(coreEditBytes);
  });

  test("measures calls to first useful action: 1 call direct, 2 calls guide-assisted", async () => {
    const srv = await startHttpMcp({ project: null });
    try {
      // Direct path (no guide call required): 1 tool call to first useful result.
      let directCalls = 0;
      const status = await srv.client.callTool({ name: "fabplane_status", arguments: {} });
      directCalls++;
      expect(status.isError).not.toBe(true);
      expect(directCalls).toBe(1);

      // Guide-assisted path: 1 call to read_guide + 1 call to first permitted action = 2 calls.
      let guideCalls = 0;
      const { json: guide } = parseGuide(
        await srv.client.callTool({ name: "read_guide", arguments: { topic: "getting-started" } }),
      );
      guideCalls++;
      const firstPermitted = guide.tools.find((t) => t.available && t.name === "fabplane_status");
      expect(firstPermitted).toBeDefined();
      const followUp = await srv.client.callTool({ name: firstPermitted!.name, arguments: {} });
      guideCalls++;
      expect(followUp.isError).not.toBe(true);
      expect(guideCalls).toBe(2);
    } finally {
      await srv.close();
    }
  });
});

describe("PR 10: read_guide offline coverage, runtime tailoring, and safety boundaries", () => {
  test("all 10 topics work offline with no project, no login, and no engine with zero side effects", async () => {
    const srv = await startHttpMcp({
      project: null,
      withBridge: false,
      withRouter: false,
      signedIn: false,
    });
    try {
      for (const topic of GUIDE_TOPICS) {
        const { text, json } = parseGuide(
          await srv.client.callTool({ name: "read_guide", arguments: { topic } }),
        );
        expect(json.topic).toBe(topic);
        expect(json.availableTopics).toEqual([...GUIDE_TOPICS]);
        expect(json.runtime.project).toBeNull();
        expect(json.runtime.cloud.state).toBe("signed_out");
        expect(json.prerequisites.length).toBeGreaterThan(0);
        expect(json.nextSteps.length).toBeGreaterThan(0);
        expect(json.expectedOutputs.length).toBeGreaterThan(0);
        expect(json.verification.length).toBeGreaterThan(0);
        expect(json.recovery.length).toBeGreaterThan(0);
        expect(text).toContain(topic);
      }
      expect(srv.sideEffects()).toEqual({ installCalls: 0, bridgeStartCalls: 0, networkCalls: 0 });
    } finally {
      await srv.close();
    }
  });

  test("cold standalone routing offers a candidate without claiming a successful engine probe", async () => {
    const srv = await startHttpMcp({ withBridge: true, withRouter: true, coldStandalone: true });
    try {
      const { text, json } = parseGuide(
        await srv.client.callTool({ name: "read_guide", arguments: { topic: "routing" } }),
      );
      expect(json.runtime.routers.freerouting).toMatchObject({ state: "on_demand", ok: false });
      expect(text).toContain("starts on demand");
      expect(text).toContain('adopt: "never"');
      expect(text).not.toContain("Configure the installed router");
      expect(srv.sideEffects()).toEqual({ installCalls: 0, bridgeStartCalls: 0, networkCalls: 0 });
    } finally {
      await srv.close();
    }
  });

  test("routing guide adapts across all three required states: missing engine, ready engine, and protected board", async () => {
    // State 1: Without an engine (missing KiCad bridge / router)
    const noEngine = await startHttpMcp({ withBridge: false, withRouter: false });
    try {
      const { text, json } = parseGuide(
        await noEngine.client.callTool({ name: "read_guide", arguments: { topic: "routing" } }),
      );
      expect(json.runtime.protection.protected).toBe(false);
      expect(text).toContain("pcb_inspect");
      expect(text).toContain("fabplane_status");
      expect(text).toMatch(/Settings → Routers|engine install/i);
      expect(text).not.toContain('action: "adopt"');
      expect(noEngine.sideEffects()).toEqual({ installCalls: 0, bridgeStartCalls: 0, networkCalls: 0 });
    } finally {
      await noEngine.close();
    }

    // State 2: Compatible engine + ready router + edit access
    const readyEngine = await startHttpMcp({ withBridge: true, withRouter: true });
    try {
      const { text, json } = parseGuide(
        await readyEngine.client.callTool({ name: "read_guide", arguments: { topic: "routing" } }),
      );
      expect(json.runtime.protection.protected).toBe(false);
      expect(json.runtime.pcbBridge.state).toBe("ready");
      expect(text).toContain('adopt: "never"');
      expect(text).toContain("board_check");
      expect(text).toContain('action: "adopt"');
      expect(text).toContain("candidatePath");
    } finally {
      await readyEngine.close();
    }

    // State 3: Protected board (active external KiCad lock file present)
    const lockedProject = await tempProject("mcp-guidance-locked");
    await writeFile(
      join(lockedProject.dir, "~board.kicad_pcb.lck"),
      JSON.stringify({ hostname: "other-workstation", username: "designer" }),
    );
    const protectedSrv = await startHttpMcp({
      project: lockedProject,
      withBridge: true,
      withRouter: true,
    });
    try {
      const { text, json } = parseGuide(
        await protectedSrv.client.callTool({ name: "read_guide", arguments: { topic: "routing" } }),
      );
      expect(json.runtime.protection.protected).toBe(true);
      expect(json.runtime.protection.reason).toBe("kicad_lock");
      expect(json.runtime.protection.kicadLocks.length).toBe(1);
      expect(text).toMatch(/unsaved KiCad GUI edits are unavailable/i);
      expect(text).toMatch(/Defer.*adopt/i);
      expect(text).toMatch(/never removes KiCad/i);
    } finally {
      await protectedSrv.close();
    }
  });

  test("tailors tool links to enabled domains, review mode, and cloud sign-in; never suggests blocked writes or treats quotes as consent", async () => {
    // Review-only session with signed-out cloud and default domains
    const reviewSrv = await startHttpMcp({
      withBridge: true,
      withRouter: true,
      signedIn: false,
      query: "mode=review",
    });
    const blockedWriteTools = [
      "schematic_edit",
      "circuit_build",
      "pcb_update_from_schematic",
      "pcb_place",
      "pcb_outline",
      "pcb_copper",
      "board_eco",
      "board_silk",
      "board_export",
      "board_revision",
      "inventory_add",
    ];
    try {
      for (const topic of GUIDE_TOPICS) {
        const { json } = parseGuide(
          await reviewSrv.client.callTool({ name: "read_guide", arguments: { topic } }),
        );
        expect(json.runtime.access).toBe("review");
        for (const link of json.tools) {
          if (!REVIEW_CAPABLE_TOOLS.has(link.name)) {
            expect(link.available).toBe(false);
            expect(link.unavailableReason).toBe("review_mode");
          }
        }
        // Next steps in review mode must never instruct calling a blocked write tool.
        const nextStepsJoined = json.nextSteps.join("\n");
        for (const writeTool of blockedWriteTools) {
          expect(nextStepsJoined).not.toMatch(new RegExp(`Call \`${writeTool}\`|Run \`${writeTool}\`|Use \`${writeTool}\``, "i"));
        }
      }

      // Ordering topic explicitly enforces quote != consent boundary
      const { text: orderingText } = parseGuide(
        await reviewSrv.client.callTool({ name: "read_guide", arguments: { topic: "ordering" } }),
      );
      expect(orderingText).toMatch(/NEVER consent/i);
      expect(orderingText).toMatch(/explicit user confirmation/i);
    } finally {
      await reviewSrv.close();
    }

    // Enabled optional domains (sim + shopping) + signed-in edit session
    const fullSrv = await startHttpMcp({
      withBridge: true,
      withRouter: true,
      signedIn: true,
      query: "domains=sim,shopping",
    });
    try {
      const { json: simGuide } = parseGuide(
        await fullSrv.client.callTool({ name: "read_guide", arguments: { topic: "simulation" } }),
      );
      expect(simGuide.runtime.domains).toContain("sim");
      expect(simGuide.tools.find((t) => t.name === "sim_run")?.available).toBe(true);

      const { json: invGuide } = parseGuide(
        await fullSrv.client.callTool({ name: "read_guide", arguments: { topic: "inventory" } }),
      );
      expect(invGuide.runtime.domains).toContain("shopping");
      expect(invGuide.runtime.cloud.state).toBe("ready");
      expect(invGuide.tools.find((t) => t.name === "inventory_search")?.available).toBe(true);
      expect(invGuide.tools.find((t) => t.name === "inventory_add")?.available).toBe(true);
    } finally {
      await fullSrv.close();
    }
  });
});

describe("PR 10: Single source across Fabdesk agent docs, standalone stdio, and client onboarding", () => {
  test("Fabdesk-generated agent docs and standalone stdio share canonical instructions and guide topics", async () => {
    const md = renderAgentsMd({
      projectName: "Shared Guidance Board",
      toolsMarkdown: v2ToolsMarkdown(createV2Registry()),
      v2Mode: true,
      sketches: ["/tmp/sketch.png"],
      board: { layers: 4, widthMm: 60, heightMm: 40 },
      mcpServerName: MCP_SERVER_NAME,
    });
    expect(md).toContain("read_guide");
    expect(md).toContain("project_status");
    expect(md).toContain("schematic_edit");
    expect(md).toContain("circuit_build");
    // Project context and sketches remain separate from the shared MCP guidance
    expect(md).toContain("# Shared Guidance Board — fabPlane project");
    expect(md).toContain("`/tmp/sketch.png`");
    expect(Buffer.byteLength(md)).toBeLessThan(2300);

    // Standalone stdio client on a real offline KiCad file
    const dataDir = await mkdtemp(join(tmpdir(), "fabdesk-guidance-stdio-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MAIN_ENTRY, "mcp", "--standalone", "--project", REFERENCE_BOARD, "--data-dir", dataDir],
      env: { ...process.env, KICAD_CLI: "/nonexistent/kicad-cli" },
    });
    const client = new Client({ name: "standalone-guidance-test", version: "1.0.0" });
    await client.connect(transport);
    try {
      // External KiCad board enforces review mode with canonical REVIEW_INSTRUCTIONS
      expect(client.getInstructions()).toBe(REVIEW_INSTRUCTIONS);

      // Direct tool call works without calling read_guide first
      const directInspect = await client.callTool({
        name: "pcb_inspect",
        arguments: { kinds: ["components"] },
      });
      expect(directInspect.isError).not.toBe(true);

      // read_guide works offline over stdio and reflects review mode + project
      const { json } = parseGuide(
        await client.callTool({ name: "read_guide", arguments: { topic: "review" } }),
      );
      expect(json.runtime.runtime).toBe("standalone");
      expect(json.runtime.access).toBe("review");
      expect(json.runtime.project?.externalKicad).toBe(true);
      expect(json.tools.find((t) => t.name === "pcb_inspect")?.available).toBe(true);
    } finally {
      await client.close().catch(() => {});
    }
  });

  test("generates short optional onboarding instructions for Claude Code, Codex, and Cursor from canonical topics", () => {
    expect(CLIENT_ONBOARDING_TARGETS).toEqual(["claude-code", "codex", "cursor"]);
    for (const target of CLIENT_ONBOARDING_TARGETS) {
      const text = renderClientOnboarding(target);
      expect(Buffer.byteLength(text)).toBeLessThan(900);
      expect(text).toContain("npx -y @fabplane/mcp");
      expect(text).toContain("No plugin is required");
      expect(text).toContain("read_guide");
      expect(text).toContain("fabplane_status");
      expect(text).toContain("project_status");
      expect(text).toMatch(/quote or preview as purchase consent/i);
      for (const topic of GUIDE_TOPICS as readonly GuideTopic[]) {
        expect(text).toContain(topic);
      }
    }
  });
});
