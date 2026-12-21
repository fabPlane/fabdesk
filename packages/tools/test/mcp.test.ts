import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  attachToRegistry,
  createUiToolRegistry,
  createV2Registry,
  toCallToolResult,
  wantsStructured,
} from "../src";
import { contextFactory, mockServices, tempProject } from "./mock-services";

async function pair(
  opts: {
    registry?: ReturnType<typeof createV2Registry>;
    initialTools?: string[];
    excludeToolsets?: readonly import("../src").ToolsetId[];
    apps?: import("../src").McpAppsMode;
    uiRegistry?: ReturnType<typeof createUiToolRegistry>;
  } = {},
) {
  const registry = opts.registry ?? createV2Registry();
  const uiRegistry = opts.uiRegistry ?? createUiToolRegistry();
  const project = await tempProject("mcp");
  const services = mockServices([project]);
  const server = new McpServer({ name: "fabdesk-test", version: "0.0.0" });
  const attachment = attachToRegistry(server, registry, contextFactory(services, project), {
    ...(opts.initialTools ? { initialTools: opts.initialTools } : {}),
    ...(opts.excludeToolsets ? { excludeToolsets: opts.excludeToolsets } : {}),
    ...(opts.apps ? { apps: opts.apps } : {}),
    uiRegistry,
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientT);
  return { client, server, attachment, project, services, registry, uiRegistry };
}

describe("mcp adapter", () => {
  test("Claude Code gets the text, not the JSON, when a tool wrote both (it hands the model structuredContent)", async () => {
    const out = { text: "finish 29s open 0 -> ACCEPT", json: { figures: { open: 0 } } };
    expect(wantsStructured(out, "claude-code")).toBe(false);
    expect(wantsStructured(out, "codex-mcp-client")).toBe(true);
    expect(wantsStructured(out, undefined)).toBe(true);
    expect(wantsStructured({ json: { a: 1 } }, "claude-code")).toBe(true);
    const forClaude = await toCallToolResult(out, { structured: false });
    expect(forClaude.structuredContent).toBeUndefined();
    expect(forClaude.content).toEqual([{ type: "text", text: "finish 29s open 0 -> ACCEPT" }]);
    expect((await toCallToolResult(out)).structuredContent).toEqual({ figures: { open: 0 } });
  });

  test("no listed input schema has array-form `items` (tuples): Codex silently drops such a tool", async () => {
    const registry = createV2Registry({ includeCad: true, includeSim: true });
    const { client, server } = await pair({ registry });
    try {
      const tuples: string[] = [];
      const walk = (o: unknown, path: string): void => {
        if (Array.isArray(o)) return o.forEach((v, i) => walk(v, `${path}[${i}]`));
        if (!o || typeof o !== "object") return;
        for (const [k, v] of Object.entries(o)) {
          if (k === "items" && Array.isArray(v)) tuples.push(path);
          walk(v, `${path}.${k}`);
        }
      };
      for (const tool of (await client.listTools()).tools) walk(tool.inputSchema, tool.name);
      expect(tuples).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("all exposed v2 tools carry explicit effect annotations and zero dynamic discovery tools exist", async () => {
    const registry = createV2Registry({ includeCad: true, includeSim: true });
    const { client, server } = await pair({ registry });
    try {
      const tools = (await client.listTools()).tools;
      const names = tools.map((t) => t.name);
      expect(tools).toHaveLength(registry.list().length);
      expect(names).not.toContain("capability_search");
      expect(names).not.toContain("capability_call");
      expect(names).not.toContain("load_toolset");
      for (const tool of tools) {
        for (const key of [
          "readOnlyHint",
          "destructiveHint",
          "openWorldHint",
          "idempotentHint",
        ] as const)
          expect(typeof tool.annotations?.[key]).toBe("boolean");
        const definition = registry.get(tool.name);
        if (definition)
          expect(tool.annotations).toEqual({ title: definition.title, ...definition.annotations });
        if (tool.annotations?.readOnlyHint) expect(tool.annotations.destructiveHint).toBe(false);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("project_status, circuit_build with progress, structured content and errors", async () => {
    const { client, server, project } = await pair();
    try {
      const status = await client.callTool({ name: "project_status", arguments: {} });
      const text = (status.content as Array<{ type: string; text?: string }>)[0]!.text!;
      expect(text).toContain('Project "mcp"');
      expect(status.structuredContent).toMatchObject({ name: "mcp" });

      await writeFile(
        join(project.dir, "circuit.netlist.json"),
        JSON.stringify({
          netlist: {
            components: [{ ref: "R1", value: "1k", footprint: "Resistor_SMD:R_0603_1608Metric", libSource: { lib: "Device", part: "R" } }],
            nets: [{ name: "SIG", nodes: [{ ref: "R1", pin: "1" }, { ref: "R1", pin: "2" }] }],
          },
          board: { widthMm: 30, heightMm: 20, copperLayers: 2 },
        }),
      );
      const progress: number[] = [];
      const build = await client.callTool({ name: "circuit_build", arguments: {} }, undefined, {
        onprogress: (p) => progress.push(p.progress),
      });
      expect(build.isError).toBeFalsy();
      expect(progress.length).toBeGreaterThan(0);
      expect(progress.at(-1)).toBe(100);

      const bad = await client.callTool({
        name: "project_status",
        arguments: { project: "does-not-exist" },
      });
      expect(bad.isError).toBe(true);
      expect((bad.content as Array<{ text: string }>)[0]!.text).toContain("no project selected");
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("resources and the shopping_list prompt are listed cleanly on v2 sessions", async () => {
    const { client, server, project } = await pair();
    try {
      await writeFile(
        join(project.dir, "circuit.netlist.json"),
        JSON.stringify({
          netlist: {
            components: [{ ref: "R1", value: "1k", footprint: "Resistor_SMD:R_0603_1608Metric", libSource: { lib: "Device", part: "R" } }],
            nets: [{ name: "SIG", nodes: [{ ref: "R1", pin: "1" }, { ref: "R1", pin: "2" }] }],
          },
          board: { widthMm: 30, heightMm: 20, copperLayers: 2 },
        }),
      );
      await client.callTool({ name: "circuit_build", arguments: {} });

      const templates = await client.listResourceTemplates();
      expect(templates.resourceTemplates.map((t) => t.uriTemplate).sort()).toEqual([
        "fabdesk://project/{id}/board-summary",
        "fabdesk://project/{id}/files/{path}",
        "fabdesk://project/{id}/manifest",
        "fabdesk://project/{id}/reports/{name}",
        "fabdesk://project/{id}/shopping-list",
      ]);
      const list = await client.listResources();
      expect(list.resources.some((r) => r.uri === `fabdesk://project/${project.id}/manifest`)).toBe(true);
      const manifest = await client.readResource({ uri: `fabdesk://project/${project.id}/manifest` });
      expect(JSON.parse(manifest.contents[0]!.text as string).name).toBe("mcp");
      const summary = await client.readResource({ uri: `fabdesk://project/${project.id}/board-summary` });
      expect(JSON.parse(summary.contents[0]!.text as string).built).toBe(true);
      const report = await client.readResource({ uri: `fabdesk://project/${project.id}/reports/build` });
      expect(JSON.parse(report.contents[0]!.text as string).ok).toBe(true);

      const prompts = await client.listPrompts();
      expect(prompts.prompts.map((p) => p.name)).toEqual(["shopping_list"]);
      const prompt = await client.getPrompt({
        name: "shopping_list",
        arguments: { request: "add 10 spare LEDs" },
      });
      const text = (prompt.messages[0]!.content as { text: string }).text;
      expect(text).toContain("board_export");
      expect(text).toContain("Request: add 10 spare LEDs");
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("MCP Apps dispatches UI_CALLABLE_TOOLS through isolated uiRegistry without leaking UI tools to agents", async () => {
    const { client, server, uiRegistry } = await pair({ apps: "on" });
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).not.toContain("shopping_list_get");
      expect(names).not.toContain("cad_status");
      expect(names).not.toContain("render_pcb_readiness");
      expect(uiRegistry.get("shopping_list_get")).toBeDefined();
      expect(uiRegistry.get("cad_status")).toBeDefined();
    } finally {
      await client.close();
      await server.close();
    }
  });
});

test("direct MCP rejects Qwen placement coordinates before mutation", async () => {
  const { client, server } = await pair({ initialTools: ["pcb_place"] });
  try {
    const result = await client.callTool({
      name: "pcb_place",
      arguments: {
        placements: [{ reference: "D1", x: 27, y: 23, flip: true }],
      },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("use position: {x, y} in mm");
  } finally {
    await client.close();
    await server.close();
  }
});

test("direct MCP rejects unknown top-level mutation fields", async () => {
  const { client, server } = await pair({ initialTools: ["pcb_place"] });
  try {
    const result = await client.callTool({
      name: "pcb_place",
      arguments: {
        placements: [{ reference: "D1", position: { x: 27, y: 23 } }],
        typo: true,
      },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("typo");
  } finally {
    await client.close();
    await server.close();
  }
});

test("a session's durable wait follows its client: initialize clientInfo, or the host a proxy names in _meta", async () => {
  const { ToolRegistry, defineTool } = await import("../src/registry");
  const { durableWaitMs } = await import("../src/durable");
  const { MCP_CLIENT_META } = await import("../src/adapters/mcp");
  const registry = new ToolRegistry([
    defineTool({
      name: "wait_probe",
      toolset: "core",
      title: "wait probe",
      description: "returns the durable wait of this call",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
      scope: "global",
      handler: async (_args, ctx) => ({ text: String(durableWaitMs(ctx)), json: { wait: durableWaitMs(ctx) } }),
    }),
  ]);
  const services = mockServices([]);
  const seen: Array<string | undefined> = [];
  const open = async (clientName: string) => {
    const server = new McpServer({ name: "fabdesk-test", version: "0.0.0" });
    attachToRegistry(server, registry, contextFactory(services, null), {
      toolsOnly: true,
      durableWaitMs: (client) => {
        seen.push(client?.name);
        return client?.toolTimeoutSec ? client.toolTimeoutSec * 1000 : client?.name === "short-host" ? 50_000 : undefined;
      },
    });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: clientName, version: "1" });
    await client.connect(clientT);
    const wait = async (meta?: Record<string, unknown>) =>
      ((await client.callTool({ name: "wait_probe", arguments: {}, ...(meta ? { _meta: meta } : {}) })).structuredContent as { wait: number }).wait;
    return { server, client, wait };
  };
  const short = await open("short-host");
  expect(await short.wait()).toBe(50_000);
  await short.client.close();
  const long = await open("long-host");
  expect(await long.wait()).toBe(durableWaitMs());
  expect(await long.wait({ [MCP_CLIENT_META]: { name: "short-host" } })).toBe(50_000);
  expect(await long.wait()).toBe(50_000);
  expect(await long.wait({ [MCP_CLIENT_META]: { name: "short-host", toolTimeoutSec: 120 } })).toBe(120_000);
  await long.client.close();
  expect(seen).toContain("long-host");
});

test("image presentation metadata survives MCP conversion with the image payload intact", async () => {
  const p = await tempProject("image-presentation");
  const path = join(p.dir, "shot.png");
  await writeFile(path, Buffer.from("image bytes"));
  const result = await toCallToolResult({ json: { path }, images: [{ path, mime: "image/png" }], imagePresentation: "inspection" });
  expect(result._meta?.["fabplane/imagePresentation"]).toBe("inspection");
  expect(result.structuredContent?.["_imagePresentation"]).toBe("inspection");
  expect(result.content.some((item) => item.type === "image" && item.data === Buffer.from("image bytes").toString("base64"))).toBe(true);
});

test("inspection markers survive the actual Messages-stream content-only boundary", async () => {
  const { MessagesStreamParser } = await import("../../agents/src/parsers/messages");
  const p = await tempProject("messages-image");
  const path = join(p.dir, "image.png");
  await writeFile(path, "pixel bytes");
  const mcp = await toCallToolResult({ images: [{ path, mime: "image/png" }], imagePresentation: "inspection" });
  const events = new MessagesStreamParser().feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "wrapped", content: mcp.content }] } });
  const result = events.find((e) => e.type === "tool_result");
  expect(result?.type).toBe("tool_result");
  const image = (result as { output: Array<{ type: string; _meta?: Record<string, unknown> }> }).output.find((block) => block.type === "image");
  expect(image?._meta?.["fabplane/imagePresentation"]).toBe("inspection");
});

test("excluded app tools cannot be listed or dispatched in agent MCP sessions", async () => {
  const f = await pair({ registry: createV2Registry({ includeApp: true }), excludeToolsets: ["app"] });
  try {
    expect([...f.attachment.registered.keys()].some((n) => n.startsWith("app_"))).toBe(false);
    expect((await f.client.listTools()).tools.some((t) => t.name.startsWith("app_"))).toBe(false);
    expect(f.uiRegistry.manifest().filter((t) => t.toolset === "app")).toHaveLength(15);
  } finally {
    await f.client.close();
    await f.server.close();
  }
});
