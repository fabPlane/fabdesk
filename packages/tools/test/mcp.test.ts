import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { attachToRegistry, createRegistry, toCallToolResult, wantsStructured } from "../src";
import { contextFactory, mockServices, tempProject } from "./mock-services";

async function pair(
  initialTools?: string[],
  capabilityExclude?: string[],
  channel?: "public" | "internal",
  excludeToolsets?: readonly import("../src").ToolsetId[],
) {
  const registry = createRegistry(channel ? { channel } : {});
  const project = await tempProject("mcp");
  const services = mockServices([project]);
  const server = new McpServer({ name: "fabdesk-test", version: "0.0.0" });
  const attachment = attachToRegistry(server, registry, contextFactory(services, project), {
    ...(initialTools ? { initialTools } : {}),
    ...(excludeToolsets ? { excludeToolsets } : {}),
    ...(capabilityExclude ? { capabilityExclude } : {}),
  });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientT);
  return { client, server, attachment, project, services, registry };
}

describe("mcp adapter", () => {
  test("Claude Code gets the text, not the JSON, when a tool wrote both (it hands the model structuredContent)", async () => {
    const out = { text: "finish 29s open 0 -> ACCEPT", json: { figures: { open: 0 } } };
    expect(wantsStructured(out, "claude-code")).toBe(false);
    expect(wantsStructured(out, "codex-mcp-client")).toBe(true);
    expect(wantsStructured(out, undefined)).toBe(true);
    expect(wantsStructured({ json: { a: 1 } }, "claude-code")).toBe(true); // no text: the JSON is the result
    const forClaude = await toCallToolResult(out, { structured: false });
    expect(forClaude.structuredContent).toBeUndefined();
    expect(forClaude.content).toEqual([{ type: "text", text: "finish 29s open 0 -> ACCEPT" }]);
    expect((await toCallToolResult(out)).structuredContent).toEqual({ figures: { open: 0 } });
  });

  test("no listed input schema has array-form `items` (tuples): Codex silently drops such a tool", async () => {
    // Codex 0.167 left board_edit and board_route out of its tool list because their schemas held z.tuple, which the
    // SDK writes as `items: [...]`; use `z.array(...).length(n)` instead.
    const registry = createRegistry();
    const { client, server } = await pair(registry.list().map((tool) => tool.name));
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
      await server.close();
    }
  });

  test("all exposed and discovered tools carry explicit effect annotations", async () => {
    const registry = createRegistry();
    const { client, server } = await pair(registry.list().map((tool) => tool.name));
    try {
      const tools = (await client.listTools()).tools;
      expect(tools).toHaveLength(registry.list().length + 2);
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

    const native = await pair(["project_status"]);
    try {
      for (const name of ["sim_run", "inventory_search", "app_wait_for"]) {
        const search = await native.client.callTool({
          name: "capability_search",
          arguments: { query: name },
        });
        const matches = (
          search.structuredContent as { matches: Array<{ name: string; annotations: unknown }> }
        ).matches;
        expect(matches.find((match) => match.name === name)?.annotations).toEqual(
          registry.get(name)!.annotations,
        );
      }
    } finally {
      await native.client.close();
      await native.server.close();
    }
  });

  test("native profile is small and searches/calls the hidden catalog", async () => {
    const { client } = await pair(["project_status", "pcb_inspect"]);
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
      "capability_call",
      "capability_search",
      "pcb_inspect",
      "project_status",
    ]);
    const undiscovered = await client.callTool({
      name: "capability_call",
      arguments: {
        name: "circuit_describe_part",
        arguments: { kind: "symbol", libId: "Device:R" },
      },
    });
    expect(undiscovered.isError).toBeFalsy();
    expect((undiscovered.content as Array<{ text?: string }>)[0]?.text).toContain("symbol Device:R");
    const search = await client.callTool({
      name: "capability_search",
      arguments: { query: "describe part pins" },
    });
    const matches = (search.structuredContent as { matches: Array<{ name: string }> }).matches;
    expect(matches.some((match) => match.name === "circuit_describe_part")).toBe(true);
    const called = await client.callTool({
      name: "capability_call",
      arguments: {
        name: "circuit_describe_part",
        arguments: { kind: "symbol", libId: "Device:R" },
      },
    });
    expect(called.isError).toBeFalsy();
    expect((called.content as Array<{ text?: string }>)[0]?.text).toContain("symbol Device:R");
  });

  test("capability calls report unknown names and return the schema for invalid arguments", async () => {
    const { client, server, registry } = await pair(["project_status"]);
    try {
      const unknown = await client.callTool({name: "capability_call", arguments: {name: "missing_capability"}});
      expect(unknown.isError).toBe(true);
      expect((unknown.content as Array<{text?: string}>)[0]?.text).toContain("unknown capability missing_capability");
      expect((unknown.content as Array<{text?: string}>)[0]?.text).toContain("capability_search");
      for (const args of [{kind: "invalid"}, {kind: "symbol", libId: "Device:R", extra: true}]) {
        const invalid = await client.callTool({name: "capability_call", arguments: {name: "circuit_describe_part", arguments: args}});
        expect(invalid.isError).toBe(true);
        expect((invalid.content as Array<{text?: string}>)[0]?.text).toContain("invalid arguments for circuit_describe_part");
        expect(invalid.structuredContent).toMatchObject({inputSchema: registry.jsonSchema(registry.get("circuit_describe_part")!)});
      }
    } finally { await client.close(); await server.close(); }
  });

  test("capability_call respects session exclusions without requiring search for available names", async () => {
    const { client, server } = await pair(["project_status"], ["load_toolset"]);
    try {
      const excluded = await client.callTool({name: "capability_call", arguments: {name: "load_toolset", arguments: {toolset: "board"}}});
      expect(excluded.isError).toBe(true);
      expect((excluded.content as Array<{text?: string}>)[0]?.text).toContain("not available in this session");
      expect((excluded.content as Array<{text?: string}>)[0]?.text).toContain("capability_search");
      expect((await client.listTools()).tools.some(t => t.name === "board_edit")).toBe(false);
      const available = await client.callTool({name: "capability_call", arguments: {name: "circuit_describe_part", arguments: {kind: "symbol", libId: "Device:R"}}});
      expect(available.isError).toBeFalsy();
    } finally { await client.close(); await server.close(); }
  });

  test("native capability search hides legacy netlist compiler operations", async () => {
    const { client } = await pair(
      ["project_status", "pcb_inspect"],
      ["circuit_build", "circuit_read_errors", "load_toolset"],
    );
    const search = await client.callTool({
      name: "capability_search",
      arguments: { query: "netlist libSource build errors", limit: 20 },
    });
    const names = (search.structuredContent as { matches: Array<{ name: string }> }).matches.map(
      (match) => match.name,
    );
    expect(names).not.toContain("circuit_build");
    expect(names).not.toContain("circuit_read_errors");
    expect(names).not.toContain("load_toolset");
  });

  test("route_run offers both routers on every channel", async () => {
    const routerEnum = async (channel: "public" | "internal") => {
      const { client, server } = await pair(undefined, undefined, channel);
      try {
        const tool = (await client.listTools()).tools.find((t) => t.name === "route_run")!;
        const router = (tool.inputSchema as { properties: Record<string, { enum?: string[] }> })
          .properties["router"]!;
        const rejected = await client.callTool({
          name: "route_run",
          arguments: { router: "freerouting", waitMs: 0 },
        });
        return { values: router.enum, rejected };
      } finally {
        await client.close();
        await server.close();
      }
    };
    const packaged = await routerEnum("public");
    expect(packaged.values).toEqual(["fab_router", "freerouting", "capacity", "tracemaker"]);
    expect((packaged.rejected.content as Array<{ text: string }>)[0]!.text).toContain(
      "board.kicad_pcb",
    );
    const internal = await routerEnum("internal");
    expect(internal.values).toEqual(packaged.values);
  });

  test("load_toolset accepts a toolset alias and reports the canonical id", async () => {
    const { client, attachment } = await pair();
    const res = await client.callTool({ name: "load_toolset", arguments: { toolset: "routing" } });
    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as { toolset: string }).toolset).toBe("route");
    expect((res.content as Array<{ text: string }>)[0]!.text).toContain('Toolset "route" enabled');
    expect(attachment.session.enabledToolsets()).toEqual(["core", "route"]);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("route_status");
    const unknown = await client.callTool({
      name: "load_toolset",
      arguments: { toolset: "routes" },
    });
    expect(unknown.isError).toBe(true);
    expect(attachment.session.enabledToolsets()).toEqual(["core", "route"]);
  });

  test("a start list hiding part of a start toolset: load_toolset exposes the rest", async () => {
    // A `start=board` session: circuit and verify are start toolsets, but the exact start list lists only some of their tools.
    const registry = createRegistry();
    const board = ["core", "render", "board"].flatMap((id) => registry.byToolset(id as never).map((t) => t.name));
    const initialTools = [...board.filter((n) => n !== "verify_drc"), "schematic_inspect", "verify_erc"];
    const project = await tempProject("mcp-board-start");
    const server = new McpServer({ name: "fabdesk-test", version: "0.0.0" });
    const attachment = attachToRegistry(server, registry, contextFactory(mockServices([project]), project), {
      initialToolsets: ["circuit", "verify", "render", "board"],
      initialTools,
    });
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await server.connect(serverT);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientT);
    try {
      let listChanged = 0;
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        listChanged++;
      });
      const listed = async () => (await client.listTools()).tools.map((t) => t.name);
      const before = await listed();
      for (const n of ["schematic_edit", "pcb_update_from_schematic", "verify_drc", "verify_gate"]) expect(before).not.toContain(n);
      // Only the toolsets the list fully exposes count as enabled.
      expect(attachment.session.enabledToolsets()).toEqual(["core", "render", "board"]);
      const circuit = await client.callTool({ name: "load_toolset", arguments: { toolset: "circuit" } });
      expect(circuit.isError).toBeFalsy();
      expect(await listed()).toEqual(expect.arrayContaining(["schematic_edit", "pcb_update_from_schematic"]));
      await client.callTool({ name: "load_toolset", arguments: { toolset: "verify" } });
      expect(await listed()).toContain("verify_gate");
      // core is always reported enabled; loading it still exposes what the start list hid (verify_drc).
      await client.callTool({ name: "load_toolset", arguments: { toolset: "core" } });
      expect(await listed()).toContain("verify_drc");
      expect(attachment.session.enabledToolsets()).toEqual(expect.arrayContaining(["core", "circuit", "verify", "render", "board"]));
      await new Promise((r) => setTimeout(r, 10));
      expect(listChanged).toBeGreaterThan(0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("core tools visible, load_toolset enables more and emits list_changed", async () => {
    const { client, attachment } = await pair();
    const initial = await client.listTools();
    const names = initial.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "capability_call",
      "capability_search",
      "circuit_build",
      "circuit_place",
      "circuit_read_errors",
      "load_toolset",
      "pcb_environment",
      "project_status",
      "render_board",
      "render_publish",
      "request_project_creation",
      "route_run",
      "verify_drc",
    ]);
    const t = initial.tools.find((x) => x.name === "circuit_build")!;
    expect(
      (t.inputSchema as { properties: Record<string, unknown> }).properties["project"],
    ).toBeDefined();
    expect(t.annotations?.idempotentHint).toBe(false);

    let listChanged = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      listChanged++;
    });
    const res = await client.callTool({ name: "load_toolset", arguments: { toolset: "export" } });
    expect(res.isError).toBeFalsy();
    const after = await client.listTools();
    expect(after.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["export_gerbers", "silk_art", "export_stencil", "export_laser_stencil"]),
    );
    expect(after.tools.length).toBe(initial.tools.length + 11);
    expect(attachment.session.enabledToolsets()).toEqual(["core", "export"]);
    await new Promise((r) => setTimeout(r, 10));
    expect(listChanged).toBeGreaterThan(0);
  });

  test("project_status, build with progress, structured content and errors", async () => {
    const { client } = await pair();
    const status = await client.callTool({ name: "project_status", arguments: {} });
    const text = (status.content as Array<{ type: string; text?: string }>)[0]!.text!;
    expect(text).toContain('Project "mcp"');
    expect(status.structuredContent).toMatchObject({
      contract: { name: "fabdesk.project-status", version: "2.0.0" },
      name: "mcp",
      lastSourceBuild: null,
      lastRelease: { status: "never" },
    });
    expect((status.structuredContent as Record<string, unknown>)["lastBuild"]).toBeUndefined();

    const progress: number[] = [];
    const build = await client.callTool({ name: "circuit_build", arguments: {} }, undefined, {
      onprogress: (p) => progress.push(p.progress),
    });
    expect(build.isError).toBeFalsy();
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1)).toBe(100);

    // Durable routing with waitMs 0 returns immediately; it needs no request heartbeats to survive
    // a client idle timeout.
    process.env["FABDESK_MCP_HEARTBEAT_MS"] = "2";
    try {
      const beats: number[] = [];
      await client.callTool(
        { name: "route_run", arguments: { timeoutMs: 1000, waitMs: 0 } },
        undefined,
        {
          onprogress: (p) => beats.push(p.progress),
        },
      );
      expect(beats.length).toBeLessThanOrEqual(1);
    } finally {
      delete process.env["FABDESK_MCP_HEARTBEAT_MS"];
    }

    const bad = await client.callTool({
      name: "circuit_read_errors",
      arguments: { project: "does-not-exist" },
    });
    expect(bad.isError).toBe(true);
    expect((bad.content as Array<{ text: string }>)[0]!.text).toContain("no project selected");
  });

  test("svg render returns an embedded resource; resources and the shopping_list prompt are listed", async () => {
    const { client, project } = await pair();
    await client.callTool({ name: "circuit_build", arguments: {} });
    await client.callTool({ name: "load_toolset", arguments: { toolset: "render" } });
    const svg = await client.callTool({ name: "render_pcb_svg", arguments: {} });
    const blocks = svg.content as Array<{ type: string }>;
    expect(blocks.map((b) => b.type)).toEqual(["text", "resource"]);

    const templates = await client.listResourceTemplates();
    expect(templates.resourceTemplates.map((t) => t.uriTemplate).sort()).toEqual([
      "fabdesk://project/{id}/board-summary",
      "fabdesk://project/{id}/files/{path}",
      "fabdesk://project/{id}/manifest",
      "fabdesk://project/{id}/reports/{name}",
      "fabdesk://project/{id}/shopping-list",
    ]);
    const list = await client.listResources();
    expect(list.resources.some((r) => r.uri === `fabdesk://project/${project.id}/manifest`)).toBe(
      true,
    );
    const manifest = await client.readResource({ uri: `fabdesk://project/${project.id}/manifest` });
    expect(JSON.parse(manifest.contents[0]!.text as string).name).toBe("mcp");
    const summary = await client.readResource({
      uri: `fabdesk://project/${project.id}/board-summary`,
    });
    expect(JSON.parse(summary.contents[0]!.text as string).built).toBe(true);
    const report = await client.readResource({
      uri: `fabdesk://project/${project.id}/reports/build`,
    });
    expect(JSON.parse(report.contents[0]!.text as string).ok).toBe(true);

    // The only prompt is `shopping_list` (`/mcp__fabdesk__shopping_list` in Claude Code).
    const prompts = await client.listPrompts();
    expect(prompts.prompts.map((p) => p.name)).toEqual(["shopping_list"]);
    const prompt = await client.getPrompt({
      name: "shopping_list",
      arguments: { request: "add 10 spare LEDs" },
    });
    const text = (prompt.messages[0]!.content as { text: string }).text;
    expect(text).toContain("shopping_list_add");
    expect(text).toContain("Request: add 10 spare LEDs");
  });
});

test("direct MCP rejects Qwen placement coordinates before mutation", async () => {
  const { client, server } = await pair(["pcb_place"]);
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
  const { client, server } = await pair(["pcb_place"]);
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
  // a proxy names its host (and its declared timeout); the hint stays for later calls of the session
  expect(await long.wait({ [MCP_CLIENT_META]: { name: "short-host" } })).toBe(50_000);
  expect(await long.wait()).toBe(50_000);
  expect(await long.wait({ [MCP_CLIENT_META]: { name: "short-host", toolTimeoutSec: 120 } })).toBe(120_000);
  await long.client.close();
  expect(seen).toContain("long-host");
});

test("image presentation metadata survives MCP conversion with the image payload intact", async () => {
  const { toCallToolResult } = await import("../src/adapters/mcp");
  const { writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const p = await tempProject("image-presentation"), path = join(p.dir,"shot.png");
  await writeFile(path,Buffer.from("image bytes"));
  const result = await toCallToolResult({ json:{path}, images:[{path,mime:"image/png"}], imagePresentation:"inspection" });
  expect(result._meta?.["fabplane/imagePresentation"]).toBe("inspection");
  expect(result.structuredContent?.["_imagePresentation"]).toBe("inspection");
  expect(result.content.some(item => item.type === "image" && item.data === Buffer.from("image bytes").toString("base64"))).toBe(true);
});

test("inspection markers survive the actual Messages-stream content-only boundary",async()=>{
 const {toCallToolResult}=await import("../src/adapters/mcp"),{MessagesStreamParser}=await import("../../agents/src/parsers/messages");
 const {writeFile}=await import("node:fs/promises"),{join}=await import("node:path"),p=await tempProject("messages-image"),path=join(p.dir,"image.png");await writeFile(path,"pixel bytes");
 const mcp=await toCallToolResult({images:[{path,mime:"image/png"}],imagePresentation:"inspection"});
 const events=new MessagesStreamParser().feed({type:"user",message:{content:[{type:"tool_result",tool_use_id:"wrapped",content:mcp.content}]}});
 const result=events.find(e=>e.type==="tool_result");expect(result?.type).toBe("tool_result");
 const image=(result as {output:Array<{type:string;_meta?:Record<string,unknown>}>}).output.find(block=>block.type==="image");expect(image?._meta?.["fabplane/imagePresentation"]).toBe("inspection");
});

test("excluded app tools cannot be listed, loaded, discovered or dispatched", async () => {
  const f=await pair(undefined,undefined,undefined,["app"]);
  try {
    expect([...f.attachment.registered.keys()].some(n=>n.startsWith("app_"))).toBe(false);
    expect((await f.client.listTools()).tools.some(t=>t.name.startsWith("app_"))).toBe(false);
    expect((await f.client.callTool({name:"load_toolset",arguments:{toolset:"app"}})).isError).toBe(true);
    const search=await f.client.callTool({name:"capability_search",arguments:{query:"screenshot"}});
    expect(JSON.stringify(search)).not.toContain('"app_screenshot"');
    expect((await f.client.callTool({name:"capability_call",arguments:{name:"app_state"}})).isError).toBe(true);
    expect(f.registry.manifest().filter(t=>t.toolset==="app")).toHaveLength(15);
  } finally { await f.client.close(); await f.server.close(); }
});
