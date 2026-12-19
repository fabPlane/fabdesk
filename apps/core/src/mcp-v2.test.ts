import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createRegistry, V2_CORE_TOOL_NAMES } from "@fabdesk/tools";
import { codexArgs, renderAgentsMd } from "@fabdesk/agents";
import { McpSessionManager } from "./mcp-sessions";
import { finishItPrompt } from "./finish-it-plan";
import { contextFactory, mockServices, tempProject } from "../../../packages/tools/test/mock-services";

const prevV2 = process.env["FABDESK_MCP_V2"];
const prevNonInteractive = process.env["FABDESK_NONINTERACTIVE"];

afterEach(() => {
  if (prevV2 === undefined) delete process.env["FABDESK_MCP_V2"];
  else process.env["FABDESK_MCP_V2"] = prevV2;
  if (prevNonInteractive === undefined) delete process.env["FABDESK_NONINTERACTIVE"];
  else process.env["FABDESK_NONINTERACTIVE"] = prevNonInteractive;
});

async function startMcpServer(opts: { interactive?: boolean } = {}) {
  const project = await tempProject("mcp-v2");
  const services = mockServices([project]);
  const registry = createRegistry();
  const ctxFactory = contextFactory(services, project);
  const manager = new McpSessionManager({
    registry,
    ctxFactory,
    version: "0.0.0-test",
    ...(opts.interactive
      ? {
          userInput: {
            enabledFor: () => true,
            handle: async () => ({ status: "answered" as const, answer: "ok" }),
          },
        }
      : {}),
  });
  const server = Bun.serve({
    port: 0,
    fetch: (req) => manager.handle(req, { token: "test-token" }),
  });
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    close: async () => {
      await manager.closeAll();
      server.stop(true);
    },
  };
}

async function connectMcp(url: string) {
  const client = new Client({ name: "v2-test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport);
  return {
    client,
    close: () => client.close().catch(() => {}),
  };
}

describe("Fabdesk v2 MCP session, prompt, and adapter integration", () => {
  test("?profile=v2 lists exact 19 flat core tools with zero discovery/app tools and concise v2 instructions", async () => {
    const srv = await startMcpServer({ interactive: false });
    try {
      const { client, close } = await connectMcp(`${srv.url}?profile=v2&project=active`);
      try {
        const listed = await client.listTools();
        const names = listed.tools.map((t) => t.name);
        expect(names).toEqual([...V2_CORE_TOOL_NAMES]);
        expect(names).not.toContain("capability_search");
        expect(names).not.toContain("capability_call");
        expect(names).not.toContain("load_toolset");
        expect(names).not.toContain("app_state");
        expect(names).not.toContain("board_edit");

        const help = await client.callTool({name:"project_status",arguments:{help:"board_check.mating"}});
        expect(help.isError).not.toBe(true);
        expect(JSON.stringify(help.content)).toContain("axisDeg");
        expect(JSON.stringify(help.content)).not.toContain("Routers:");
        expect(listed.tools.find(t=>t.name==="board_check")?.description).toContain("mating");
        const instructions = client.getInstructions() ?? "";
        expect(instructions).toContain("schematic_edit");
        expect(instructions).toContain("circuit_build");
        expect(instructions).not.toContain("load_toolset");
        expect(instructions).not.toContain("board_edit");
        expect(instructions).not.toContain("fabdesk://docs/board-workflow");
      } finally {
        await close();
      }
    } finally {
      await srv.close();
    }
  });

  test("v2 is active by default without env flags, adds ?domains=cad,sim on demand, and respects FABDESK_NONINTERACTIVE=1", async () => {
    delete process.env["FABDESK_MCP_V2"];
    const srv = await startMcpServer({ interactive: true });
    try {
      // Workspace sessions also get project creation.
      delete process.env["FABDESK_NONINTERACTIVE"];
      const interactive = await connectMcp(srv.url);
      try {
        const names = (await interactive.client.listTools()).tools.map((t) => t.name);
        expect(names).toContain("request_user_input");
        expect(names).not.toContain("capability_search");
        expect(names).not.toContain("load_toolset");
        expect(names).toContain("request_project_creation");
        expect(names.length).toBe(V2_CORE_TOOL_NAMES.length + 2);
      } finally {
        await interactive.close();
      }

      // Headless + domains=cad,sim omits request_user_input and adds 4 domain tools
      process.env["FABDESK_NONINTERACTIVE"] = "1";
      const headlessDomains = await connectMcp(`${srv.url}?domains=cad,sim`);
      try {
        const names = (await headlessDomains.client.listTools()).tools.map((t) => t.name);
        expect(names).not.toContain("request_user_input");
        expect(names).toContain("cad_status");
        expect(names).toContain("cad_python");
        expect(names).toContain("cad_export");
        expect(names).toContain("cad_enclosure");
        expect(names).toContain("sim_run");
        expect(names.length).toBe(V2_CORE_TOOL_NAMES.length + 6);
      } finally {
        await headlessDomains.close();
      }

      // Planning profile exposes only request_project_creation
      const planning = await connectMcp(`${srv.url}?profile=planning`);
      try {
        const names = (await planning.client.listTools()).tools.map((t) => t.name);
        expect(names).toEqual(["request_project_creation"]);
      } finally {
        await planning.close();
      }
    } finally {
      await srv.close();
    }
  });

  test("v2 agent docs, finishItPrompt, and codexArgs wire v2 cleanly without v1 ceremony leaks", () => {
    const md = renderAgentsMd({
      projectName: "AmpTest",
      toolsMarkdown: "| `board_check` | Run KiCad DRC and ERC |",
      sketches: [],
      board: { layers: 4 },
      mcpServerName: "fabdesk",
      v2Mode: true,
    });
    expect(md).toContain("board_check");
    expect(md).toContain("Never create symlinks in the project root");
    expect(md).not.toContain("capability_search");
    expect(md).not.toContain("load_toolset");
    expect(md).not.toContain("release_build");
    expect(md).not.toContain("verify_drc");

    const prompt = finishItPrompt(
      {
        projectName: "AmpTest",
        snapshot: {
          hasNetlist: false,
          netlistComponents: 0,
          hasBoard: true,
          hasSchematic: true,
          routed: false,
          verified: false,
        } as never,
        remaining: ["route", "verify"],
      },
      { boardChecks: true, nonInteractive: true, v2Mode: true },
    );
    expect(prompt).toContain("board_route");
    expect(prompt).toContain("board_check");
    expect(prompt).not.toContain("load_toolset");
    expect(prompt).not.toContain("board_review");
    expect(prompt).not.toContain("board_edit");

    const baseSession = {
      cwd: "/tmp/demo",
      prompt: "route board",
      attachments: [],
      mcp: { url: "http://127.0.0.1:4100/mcp", token: "tok" },
      permission: "acceptEdits" as const,
      runtimeMode: "full" as const,
    };

    delete process.env["FABDESK_MCP_V2"];
    const defaultArgs = codexArgs(baseSession, "codex");
    expect(defaultArgs.join(" ")).toContain("profile=v2");
    expect(defaultArgs.join(" ")).not.toContain("profile=native");
  });
});
