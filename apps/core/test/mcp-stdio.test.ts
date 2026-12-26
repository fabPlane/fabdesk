import { createEngineeringPythonService } from "../src/engineering-python";
import { MCP_SESSION_CONTRACT } from "@fabdesk/protocol";
import { Store } from "../src/db";
import { ProjectStore } from "../src/projects";
import { VERSION } from "../src/config";
import { probeLiveDaemon } from "../src/mcp-stdio";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MCP_APPS_EXTENSION, MCP_APP_MIME, REVIEW_CAPABLE_TOOLS, V2_CORE_TOOL_NAMES, V2_INSTRUCTIONS, type CoreServices } from "@fabdesk/tools";
import { serve, type Daemon } from "./serve-fixture";
import { canonicalizeJson } from "./canonicalize-json";
import { mockServices } from "../../../packages/tools/test/mock-services";

let home: string;
let daemon: Daemon;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "fabdesk-stdio-"));
  const projects = await mkdtemp(join(home, "projects-"));
  await symlink(projects, join(home, "Fabdesk"), "junction");
  process.env["FABDESK_PROJECTS_DIR"] = join(home, "Fabdesk");
  process.env["FABDESK_TOKEN"] = "test-token-0123456789abcdef";
  daemon = await serve({
    port: 0,
    dataDir: home,
    handshakeFile: join(home, "desktop-daemon.json"),
    localAuth: true,
    parentPid: process.pid,
    quiet: true,
    watchProjects: false,
    services: async ({ projects, bus, store }) =>
      mockServices([], {
        projects,
        engineeringPython: createEngineeringPythonService({ home }),
        bus: { emit: (e) => bus.emit(e) },
        routeRuns: store.routeRuns,
      }) as unknown as CoreServices,
  });
});

afterAll(async () => {
  await daemon.close("tests done");
});

/** `fabdesk-core mcp` as an MCP host would launch it, proxying to the daemon above. */
async function connect(
  extraArgs: string[],
  uiHost: boolean,
  name?: string,
  extraEnv: Record<string, string | undefined> = {},
) {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), FABDESK_LOG_LEVEL: "error" };
  delete env["FABDESK_MCP_V2_DOMAINS"];
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["run", join(import.meta.dir, "../src/main.ts"), "mcp", "--data-dir", home, "--handshake-file", join(home, "desktop-daemon.json"), ...extraArgs],
    env,
    stderr: "ignore",
  });
  const client = new Client(
    { name: name ?? (uiHost ? "apps-host" : "terminal-agent"), version: "0" },
    uiHost
      ? { capabilities: { extensions: { [MCP_APPS_EXTENSION]: { mimeTypes: [MCP_APP_MIME] } } } }
      : {},
  );
  await client.connect(transport);
  return client;
}

describe("stdio proxy and MCP Apps", () => {
  test("hosts that advertise MCP Apps get the views through the proxy; plain agents do not", async () => {
    const plain = await connect([], false);
    expect(plain.getServerVersion()).toMatchObject({
      name: "fabdesk",
      title: "fabPlane",
      icons: [expect.objectContaining({ mimeType: "image/svg+xml" })],
    });
    expect((await plain.listTools()).tools.map((t) => t.name)).not.toContain("board_viewer");
    await plain.close();

    const host = await connect([], true);
    const names = (await host.listTools()).tools.map((t) => t.name);
    expect(names).toContain("board_viewer");
    expect(names).toContain("shopping_list_viewer");
    expect(names).not.toContain("shopping_list_get");
    const ui = await host.readResource({ uri: "ui://fabdesk/boards" });
    expect(ui.contents[0]!.mimeType).toBe(MCP_APP_MIME);
    await host.close();

    // --apps (Codex plugin) forces them for a client that says nothing.
    const forced = await connect(["--apps"], false);
    expect((await forced.listTools()).tools.map((t) => t.name)).toContain("board_viewer");
    await forced.close();

    // Replaced and closed proxy sessions are released on the daemon.
    for (let i = 0; i < 50 && daemon.mcp.activeCount() > 0; i++)
      await new Promise((r) => setTimeout(r, 100));
    expect(daemon.mcp.activeCount()).toBe(0);
  }, 60_000);
});

describe("stdio proxy: flat v2 surface for an external agent", () => {
  const api = (path: string, init: RequestInit = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" },
    });
  const project = async (name: string, pcb: string | null) => {
    const created = (await (await api("/projects", { method: "POST", body: JSON.stringify({ name }) })).json()) as { path: string };
    await writeFile(join(created.path, "board.kicad_pro"), "{}\n");
    await writeFile(join(created.path, "board.kicad_sch"), "(kicad_sch (version 20231120))\n");
    await writeFile(join(created.path, "board.kicad_pcb"), pcb ?? "(kicad_pcb (version 20240108))\n");
    return created.path;
  };

  test("new Desktop projects connect both clients before the first build", async () => {
    const created = await (await api("/projects", { method: "POST", body: JSON.stringify({ name: "Fresh board" }) })).json() as { path: string; id: string };
    const claude = await Bun.file(join(created.path, ".mcp.json")).json();
    const codex = Bun.TOML.parse(await Bun.file(join(created.path, ".codex/config.toml")).text()) as {
      mcp_servers: { fabplane: { command: string; args: string[] } };
    };
    for (const entry of [claude.mcpServers.fabplane, codex.mcp_servers.fabplane]) {
      const client = new Client({ name: "project-discovery", version: "1" });
      try {
        await client.connect(new StdioClientTransport({ command: entry.command, args: entry.args, cwd: home }));
        const status = await client.callTool({ name: "fabplane_status", arguments: {} });
        expect(status.structuredContent).toMatchObject({
          runtime: "daemon", access: "edit", project: { id: created.id, dir: created.path },
        });
      } finally {
        await client.close();
      }
    }
  }, 30_000);

  test("both placed and empty projects expose the flat 19-tool v2 surface and bind the proxy project", async () => {
    const placed = await project("Placed Board", '(kicad_pcb (version 20240108)\n  (footprint "Resistor_SMD:R_0402"\n  )\n)\n');
    const board = await connect(["--project", placed], false, "codex-mcp-client");
    const names = (await board.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...V2_CORE_TOOL_NAMES].sort());
    expect(board.getInstructions() ?? "").toBe(V2_INSTRUCTIONS);
    const status = await board.callTool({ name: "project_status", arguments: {} });
    expect(status.isError).toBeFalsy();
    await board.close();

    const empty = await project("No Board Yet", null);
    const plain = await connect(["--project", empty], false);
    const plainNames = (await plain.listTools()).tools.map((t) => t.name).sort();
    expect(plainNames).toEqual([...V2_CORE_TOOL_NAMES].sort());
    expect(plain.getInstructions() ?? "").not.toContain("load_toolset");
    await plain.close();
    for (let i = 0; i < 50 && daemon.mcp.activeCount() > 0; i++) await new Promise((r) => setTimeout(r, 100));
  }, 60_000);
});

describe("stdio standalone mode matches daemon v2 default and app toolset exclusion", () => {
  async function connectStandalone(
    extraEnv: Record<string, string | undefined> = {},
    extraArgs: string[] = [],
    confirm?: () => boolean,
  ) {
    const standaloneHome = extraEnv["FABDESK_HOME"] ?? await mkdtemp(join(tmpdir(), "fabdesk-stdio-standalone-"));
    const env: Record<string, string> = { ...(process.env as Record<string, string>), FABDESK_LOG_LEVEL: "error" };
    delete env["FABDESK_MCP_ALLOW_APP_TOOLS"];
    delete env["FABDESK_MCP_V2"];
    delete env["FABDESK_MCP_V2_DOMAINS"];
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["run", join(import.meta.dir, "../src/main.ts"), "mcp", "--standalone", "--data-dir", standaloneHome, ...extraArgs],
      env,
      stderr: "ignore",
    });
    const client = new Client({ name: "standalone-agent", version: "0" }, confirm ? { capabilities: { elicitation: { form: {} } } } : {});
    if (confirm) client.setRequestHandler(ElicitRequestSchema, async () =>
      confirm() ? { action: "accept", content: { confirm: true } } : { action: "decline" });
    await client.connect(transport);
    return client;
  }

  test("two standalone processes initialize against the same registered project", async () => {
    const profile = await mkdtemp(join(tmpdir(), "fabdesk-stdio-shared-"));
    const root = join(profile, "projects");
    const store = Store.open(join(profile, "fabdesk.db"));
    const projects = new ProjectStore(store.projects, root, () => {}, { watch: false });
    try {
      await projects.init();
      const project = await projects.create("Shared fixture");
      const registered = store.projects.list();
      expect(registered).toMatchObject([{ id: project.id, path: project.path }]);

      const initialize = async () => {
        const client = await connectStandalone(
          { FABDESK_HOME: profile, FABDESK_PROJECTS_DIR: root, FABDESK_OFFLINE: "1" },
          ["--project", project.path],
        );
        try {
          expect(client.getServerVersion()?.name).toBe("fabdesk");
        } finally {
          await client.close();
        }
      };
      await Promise.all([initialize(), initialize()]);
      expect(store.projects.list()).toEqual(registered);
    } finally {
      projects.close();
      store.close();
    }
  }, 30_000);

  test("excludes app toolset and v1 discovery tools by default; FABDESK_MCP_ALLOW_APP_TOOLS=1 re-enables app tools", async () => {
    const client = await connectStandalone();
    try {
      const listed = (await client.listTools()).tools.map((t) => t.name);
      expect(listed.filter((n) => n.startsWith("app_"))).toEqual([]);
      expect(listed).not.toContain("load_toolset");
      expect(listed).not.toContain("capability_search");
      expect(listed).not.toContain("capability_call");
      expect(listed.sort()).toEqual([...V2_CORE_TOOL_NAMES, "request_project_creation"].sort());
    } finally {
      await client.close();
    }

    const optedIn = await connectStandalone({ FABDESK_MCP_ALLOW_APP_TOOLS: "1" });
    try {
      const listed = (await optedIn.listTools()).tools.map((t) => t.name);
      expect(listed).toContain("app_state");
    } finally {
      await optedIn.close();
    }
  }, 60_000);

  test("standalone stdio and HTTP daemon expose identical flat v2 surface by default", async () => {
    const prevNonInteractive = process.env["FABDESK_NONINTERACTIVE"];
    process.env["FABDESK_NONINTERACTIVE"] = "1";

    const v2Home = await mkdtemp(join(tmpdir(), "fabdesk-http-v2-"));
    const v2Daemon = await serve({
      port: 0,
      dataDir: v2Home,
      handshakeFile: join(v2Home, "daemon.json"),
      localAuth: true,
      parentPid: process.pid,
      quiet: true,
      watchProjects: false,
      services: async ({ projects, bus, store }) =>
        mockServices([], {
          projects,
          bus: { emit: (e) => bus.emit(e) },
          routeRuns: store.routeRuns,
        }) as unknown as CoreServices,
    });

    const httpClient = new Client({ name: "v2-http-agent", version: "0" }, {});
    const httpTransport = new StreamableHTTPClientTransport(new URL(`${v2Daemon.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${v2Daemon.token}` } },
    });
    const stdioClient = await connectStandalone({
      FABDESK_NONINTERACTIVE: "1",
    });

    try {
      await httpClient.connect(httpTransport);

      const httpTools = (await httpClient.listTools()).tools.map((t) => t.name).sort();
      const stdioTools = (await stdioClient.listTools()).tools.map((t) => t.name).sort();
      const expectedTools = [...V2_CORE_TOOL_NAMES, "request_project_creation"].sort();

      expect(stdioTools).toEqual(expectedTools);
      expect(httpTools).toEqual(expectedTools);
      expect(stdioClient.getInstructions() ?? "").toBe(V2_INSTRUCTIONS);
      expect(httpClient.getInstructions() ?? "").toBe(V2_INSTRUCTIONS);
    } finally {
      await Promise.all([
        httpClient.close().catch(() => {}),
        stdioClient.close().catch(() => {}),
        v2Daemon.close("v2 stdio parity test done").catch(() => {}),
      ]);
      if (prevNonInteractive === undefined) delete process.env["FABDESK_NONINTERACTIVE"];
      else process.env["FABDESK_NONINTERACTIVE"] = prevNonInteractive;
    }
  }, 60_000);

  test("standalone and proxied daemon expose identical schemas when requesting shopping,sim,cad domains (PR 1/2 parity)", async () => {
    const normalizeTools = (tools: Awaited<ReturnType<Client["listTools"]>>["tools"]) =>
      canonicalizeJson([...tools].sort((a, b) => a.name.localeCompare(b.name)));

    // 1. Requested via FABDESK_MCP_V2_DOMAINS env (reproduces the original 28 vs 20 discrepancy)
    const standaloneEnv = await connectStandalone({
      FABDESK_NONINTERACTIVE: "1",
      FABDESK_MCP_V2_DOMAINS: "shopping,sim,cad",
    });
    const proxiedEnv = await connect([], false, "env-domain-agent", {
      FABDESK_NONINTERACTIVE: "1",
      FABDESK_MCP_V2_DOMAINS: "shopping,sim,cad",
    });
    // 2. Requested via --domains CLI flag
    const proxiedFlag = await connect(["--domains", "shopping,sim,cad"], false, "flag-domain-agent", {
      FABDESK_NONINTERACTIVE: "1",
    });

    try {
      const [sTools, pEnvTools, pFlagTools] = await Promise.all([
        standaloneEnv.listTools(),
        proxiedEnv.listTools(),
        proxiedFlag.listTools(),
      ]);
      const sNorm = normalizeTools(sTools.tools);
      expect(normalizeTools(pEnvTools.tools)).toEqual(sNorm);
      expect(normalizeTools(pFlagTools.tools)).toEqual(sNorm);
      const names = sTools.tools.map((t) => t.name);
      expect(names).toContain("cad_status");
      expect(names).toContain("sim_run");
      expect(names).toContain("shopping_list");
    } finally {
      await Promise.all([
        standaloneEnv.close().catch(() => {}),
        proxiedEnv.close().catch(() => {}),
        proxiedFlag.close().catch(() => {}),
      ]);
    }
  }, 60_000);

  test("standalone edit requires approval and switches to the editable copy only", async () => {
    const source = await mkdtemp(join(tmpdir(), "ordinary KiCad "));
    const canonicalSource = await realpath(source);
    const copy = canonicalSource + "-fabplane";
    const files = {
      "led.kicad_pro": "{}",
      "led.kicad_pcb": "(kicad_pcb (version 20241229))",
      "led.kicad_sch": '(kicad_sch (sheet (property "Sheetfile" "child.kicad_sch")))',
      "child.kicad_sch": "(kicad_sch)",
      "led.kicad_dru": "(version 1)",
      "fp-lib-table": "(fp_lib_table (version 7))\n",
      "sym-lib-table": "(sym_lib_table (version 7))\n",
    };
    for (const [name, content] of Object.entries(files)) await writeFile(join(source, name), content);
    const args = ["--mode", "edit", "--project", source];
    let approve = false;
    const client = await connectStandalone({ FABDESK_NONINTERACTIVE: undefined }, args, () => approve);
    const names = async () => (await client.listTools()).tools.map(t => t.name);
    const call = (name: string, input = {}) => client.callTool({ name, arguments: input });
    try {
      expect(await names()).toContain("project_import_copy");
      expect(await names()).toContain("circuit_build");
      expect((await call("fabplane_status")).structuredContent).toMatchObject({ access: "review" });
      expect((await call("pcb_place", { placements: [{ reference: "R1", position: { x: 1, y: 2 } }] })).isError).toBe(true);
      expect((await call("project_import_copy")).isError).toBe(true);
      expect(await Bun.file(join(copy, "fabdesk.json")).exists()).toBe(false);
      approve = true;
      for (const destination of [source, join(source, "nested")])
        expect((await call("project_import_copy", { destination })).isError).toBe(true);
      expect((await call("project_import_copy")).structuredContent).toMatchObject({ project: copy, access: "edit" });
      expect(await names()).toContain("circuit_build");
      expect(await names()).not.toContain("project_import_copy");
      expect(JSON.stringify(await call("board_revision", { action: "list" }))).toContain("imported-original");
      expect((await call("fabplane_status")).structuredContent).toMatchObject({ access: "edit", project: { dir: copy } });
      expect((await call("project_status", { project: source })).isError).toBe(true);
      expect((await readdir(source)).sort()).toEqual(Object.keys(files).sort());
      for (const [name, content] of Object.entries(files)) {
        expect(await readFile(join(source, name), "utf8")).toBe(content);
        expect(await readFile(join(copy, name.replace(/^led[.]/, "board.")), "utf8")).toBe(content);
      }
    } finally { await client.close(); }
    const approved = source + "-approved";
    const preset = await connectStandalone({}, [...args, "--approve-import-copy", approved]);
    try {
      expect((await preset.callTool({ name: "project_import_copy", arguments: { destination: source + "-other" } })).isError).toBe(true);
      expect((await preset.callTool({ name: "project_import_copy", arguments: {} })).structuredContent).toMatchObject({ project: canonicalSource + "-approved" });
    } finally { await preset.close(); }
    for (const policy of ["review", "edit"]) {
      const other = await connectStandalone({ FABDESK_MCP_MODE: policy }, args);
      try {
        const listed = (await other.listTools()).tools.map(t => t.name);
        if (policy === "review") expect(listed).not.toContain("project_import_copy");
        expect((await other.callTool({ name: "project_import_copy", arguments: { destination: source + "-extra" } })).isError).toBe(true);
      } finally { await other.close(); }
    }
  }, 30_000);

  test("a design request after review sets up an approved copy with rollback in the same session", async () => {
    const source = await mkdtemp(join(tmpdir(), "plain-kicad-"));
    const copy = source + "-fabplane";
    const board = "(kicad_pcb (version 20241229))";
    await writeFile(join(source, "led.kicad_pro"), "{}");
    await writeFile(join(source, "led.kicad_sch"), "(kicad_sch)");
    await writeFile(join(source, "led.kicad_pcb"), board);
    let approvals = 0;
    const client = await connectStandalone({ FABDESK_NONINTERACTIVE: undefined, FABDESK_DISABLE_KICAD_CLI: "1" }, ["--project", source], () => { approvals++; return true; });
    const call = (name: string, args = {}) => client.callTool({ name, arguments: args });
    try {
      expect((await call("fabplane_status")).structuredContent).toMatchObject({ access: "review" });
      expect(approvals).toBe(0);
      // Unknown R1 is deliberately refused by the editor after setup.
      await call("pcb_place", { placements: [{ reference: "R1", position: { x: 1, y: 2 } }] });
      expect(approvals).toBe(1);
      expect((await call("fabplane_status")).structuredContent).toMatchObject({ access: "edit", project: { dir: copy } });
      const inspection = await call("pcb_inspect", { pcb: "led.kicad_pcb" });
      expect(inspection.isError).not.toBe(true);
      expect(JSON.stringify(inspection.structuredContent)).toContain("board.kicad_pcb");
      await writeFile(join(copy, "board.kicad_pcb"), board + "\n");
      const restore = await call("board_revision", { action: "restore", name: "imported-original" });
      expect(restore.isError, JSON.stringify(restore.content)).not.toBe(true);
      expect(await readFile(join(copy, "board.kicad_pcb"), "utf8")).toBe(board);
      expect(await readFile(join(source, "led.kicad_pcb"), "utf8")).toBe(board);
    } finally { await client.close(); }
  }, 30_000);

  test("empty standalone target offers creation and stays empty on missing engine", async () => {
    const dir = await mkdtemp(join(tmpdir(), "empty board "));
    const client = await connectStandalone({ FABDESK_DISABLE_KICAD_CLI: "1" }, ["--mode", "edit", "--project", dir]);
    try {
      const listed = (await client.listTools()).tools.map(t => t.name);
      // Expose the full design toolset alongside project_create from init for caching clients (#186),
      // while blocking design writes until project_create initializes the folder.
      expect(listed).toContain("fabplane_status");
      expect(listed).toContain("project_create");
      expect(listed).toContain("circuit_build");
      const preWrite = await client.callTool({ name: "circuit_build", arguments: { showSchema: true } });
      expect(preWrite.isError).toBe(true);
      expect(JSON.stringify(preWrite.content)).toContain("project_create");
      expect((await client.callTool({ name: "project_create", arguments: {} })).isError).toBe(true);
      expect(await readdir(dir)).toEqual([]);
    } finally { await client.close(); }
  }, 15_000);

  test("review mode blocks hidden mutations and external KiCad projects enforce review across standalone and daemon", async () => {
    const extDir = await mkdtemp(join(tmpdir(), "fabdesk-ext-kicad-"));
    await writeFile(join(extDir, "demo.kicad_pcb"), "(kicad_pcb (version 20240108))\n");

    const standaloneExt = await connectStandalone({}, ["--project", extDir]);
    const proxiedExt = await connect(["--project", extDir], false, "ext-agent");
    try {
      const [sTools, pTools] = await Promise.all([standaloneExt.listTools(), proxiedExt.listTools()]);
      const sNames = sTools.tools.map((t) => t.name).sort();
      const pNames = pTools.tools.map((t) => t.name).sort();
      expect(pNames).toEqual(sNames);
      for (const name of pNames) {
        expect(REVIEW_CAPABLE_TOOLS.has(name)).toBe(true);
      }
      // Calling a hidden mutating tool by name must fail in review mode.
      const denied = await proxiedExt.callTool({ name: "pcb_place", arguments: {} });
      expect(denied.isError).toBe(true);
    } finally {
      await Promise.all([standaloneExt.close().catch(() => {}), proxiedExt.close().catch(() => {})]);
    }
  }, 60_000);

  test("the Fabdesk v2 endpoint, attached and standalone clients return the same saved board inventory and Python snapshot facts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fabdesk-agent-parity-"));
    const board = join(dir, "demo.kicad_pcb");
    await Bun.write(board, Bun.file(join(import.meta.dir, "fixtures/reference-offline-board.kicad_pcb")));
    const direct = new Client({ name: "fabdesk-agent", version: "0" }, {});
    const url = new URL("/mcp", daemon.url);
    url.searchParams.set("profile", "v2");
    url.searchParams.set("project", board);
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
    });
    const clients = [direct];
    try {
      await direct.connect(transport);
      clients.push(await connect(["--project", board], false));
      clients.push(await connectStandalone({}, ["--project", board]));
      const facts = [];
      for (const client of clients) {
        const result = await client.callTool({ name: "bom_extract", arguments: {} });
        expect(result.isError).toBeFalsy();
        const bom = result.structuredContent!;
        expect(bom).toMatchObject({ bomKind: "board-inventory", cartSyncAllowed: false });
        const info = await client.callTool({ name: "python_info", arguments: {} });
        expect(info.isError).toBeFalsy();
        const isolation = info.structuredContent!["isolation"] as { supported: boolean };
        const calculation = await client.callTool({
          name: "python_exec",
          arguments: { code: "import hashlib; write_result(hashlib.sha256(open(BOARD_PATH, 'rb').read()).hexdigest())" },
        });
        expect(Boolean(calculation.isError)).toBe(!isolation.supported);
        const snapshot = calculation.structuredContent?.["result"];
        if (isolation.supported) expect(snapshot).toBe(new Bun.CryptoHasher("sha256").update(await Bun.file(board).arrayBuffer()).digest("hex"));
        facts.push({ revision: bom["revision"], lines: bom["lines"], coverage: bom["coverage"],
          sandbox: isolation.supported, snapshot });
      }
      expect(facts[1]).toEqual(facts[0]);
      expect(facts[2]).toEqual(facts[0]);
    } finally {
      await transport.terminateSession().catch(() => {});
      await Promise.all(clients.map(c => c.close()));
    }
  }, 30000);

  test("unknown domains are rejected with a clear error on HTTP and CLI", async () => {
    const res = await fetch(`${daemon.url}/mcp?domains=nonexistent`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { message?: string } };
    expect(body.error?.message).toContain("Unknown MCP domain");

    const proc = Bun.spawn(
      [process.execPath, "run", join(import.meta.dir, "../src/main.ts"), "mcp", "--domains", "bogus_domain"],
      { stderr: "pipe", stdout: "pipe" },
    );
    const code = await proc.exited;
    const stderr = await new Response(proc.stderr).text();
    expect(code).toBe(2);
    expect(stderr).toContain("Unknown MCP domain");
  }, 30_000);

  test("FABDESK_MCP_MODE=review is enforced on both standalone and proxied daemon", async () => {
    const standaloneRev = await connectStandalone({ FABDESK_MCP_MODE: "review" });
    const proxiedRev = await connect([], false, "env-review-agent", { FABDESK_MCP_MODE: "review" });
    try {
      const [sTools, pTools] = await Promise.all([standaloneRev.listTools(), proxiedRev.listTools()]);
      const sNames = sTools.tools.map((t) => t.name).sort();
      const pNames = pTools.tools.map((t) => t.name).sort();
      expect(pNames).toEqual(sNames);
      expect(sNames).not.toContain("pcb_place");
      expect(pNames).not.toContain("pcb_place");
      for (const name of sNames) expect(REVIEW_CAPABLE_TOOLS.has(name)).toBe(true);
    } finally {
      await Promise.all([standaloneRev.close().catch(() => {}), proxiedRev.close().catch(() => {})]);
    }
  }, 60_000);

  test("fabplane_status succeeds through the desktop proxy with --project and reports runtime=daemon", async () => {
    const extDir = await mkdtemp(join(tmpdir(), "fabdesk-proxy-status-"));
    await writeFile(join(extDir, "demo.kicad_pcb"), "(kicad_pcb (version 20240108))\n");
    const proxied = await connect(["--project", extDir], false, "status-proxy-agent");
    try {
      const res = await proxied.callTool({ name: "fabplane_status", arguments: {} });
      expect(res.isError).toBeFalsy();
      const data = res.structuredContent as Record<string, any>;
      expect(data["runtime"]).toBe("daemon");
      expect(data["access"]).toBe("review");
      expect(data["project"]).toMatchObject({ externalKicad: true });
    } finally {
      await proxied.close();
    }
  }, 30_000);

  test("authentication alone cannot establish daemon identity or contract compatibility", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fabdesk-contract-"));
    const path = join(dir, "daemon.json");
    const identity = { ok: true, pid: process.pid, version: VERSION, channel: "public", mcpContract: MCP_SESSION_CONTRACT };
    let health = identity;
    const server = Bun.serve({ port: 0, fetch: () => Response.json(health) });
    try {
      const hs = { ...identity, port: server.port, startedAt: new Date().toISOString(), token: crypto.randomUUID(), authMode: "local" };
      await writeFile(path, JSON.stringify(hs));
      expect((await probeLiveDaemon(path)).status).toBe("ready");
      for (const mismatch of [{ pid: 0 }, { channel: "internal" }, { mcpContract: 0 }]) {
        health = { ...identity, ...mismatch };
        expect((await probeLiveDaemon(path)).status).toBe("incompatible");
      }
      health = { ...identity, version: "0.0.1" };
      await writeFile(path, JSON.stringify({ ...hs, version: health.version }));
      expect((await probeLiveDaemon(path)).status).toBe("incompatible");
    } finally {
      server.stop(true);
    }
  });

  test("a secondary PCB cannot silently select a managed project's default board", async () => {
    const response = await fetch(`${daemon.url}/projects`, {
      method: "POST", headers: { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Multiple boards" }),
    });
    const { path } = await response.json() as { path: string };
    for (const name of ["board.kicad_pro", "board.kicad_sch", "board.kicad_pcb", "other.kicad_pcb"])
      await writeFile(join(path, name), "");
    const args = ["--project", join(path, "other.kicad_pcb")];
    await expect(connectStandalone({}, args)).rejects.toThrow();
    await expect(connect(args, false)).rejects.toThrow();
  }, 15000);

  test("unresolvable explicit targets cannot silently open a different project", async () => {
    const missing = join(home, "missing-project");
    await expect(connectStandalone({}, ["--project", missing])).rejects.toThrow();
    await expect(connect(["--project", missing], false)).rejects.toThrow();
  }, 15000);

  test("reachable incompatible daemon fails closed instead of silently starting standalone", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "fabdesk-incompat-daemon-"));
    const fakeServer = Bun.serve({
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/health") {
          return Response.json({ ok: true, runtimeId: "different-runtime-id" });
        }
        return new Response("unauthorized", { status: 401 });
      },
    });
    try {
      await writeFile(
        join(fakeHome, "daemon.json"),
        JSON.stringify({
          host: "127.0.0.1",
          port: fakeServer.port,
          pid: process.pid,
          token: crypto.randomUUID(),
          version: VERSION,
          startedAt: new Date().toISOString(),
          channel: "public",
          authMode: "local",
          runtimeId: "expected-runtime-id-0123456789",
        }),
      );
      const proc = Bun.spawn(
        [process.execPath, "run", join(import.meta.dir, "../src/main.ts"), "mcp", "--data-dir", fakeHome],
        { stderr: "pipe", stdout: "pipe" },
      );
      const code = await proc.exited;
      const stderr = await new Response(proc.stderr).text();
      expect(code).toBe(2);
      expect(stderr).toMatch(/incompatible|second writer/i);
    } finally {
      fakeServer.stop(true);
    }
  }, 30_000);

  test("malformed daemon health JSON and auth timeout fail closed as incompatible (never stale)", async () => {
    const cases = [
      {
        name: "malformed health JSON",
        fetch(req: Request) {
          if (new URL(req.url).pathname === "/health") {
            return new Response("{not-valid-json", { status: 200, headers: { "content-type": "application/json" } });
          }
          return new Response("ok");
        },
      },
      {
        name: "settings auth timeout after health succeeds",
        async fetch(req: Request) {
          if (new URL(req.url).pathname === "/health") {
            return Response.json({ ok: true, pid: process.pid, version: VERSION, channel: "public", mcpContract: MCP_SESSION_CONTRACT, runtimeId: "expected-runtime-id-0123456789" });
          }
          // Hold /settings open past the 1500ms probe timeout.
          await new Promise((r) => setTimeout(r, 2500));
          return Response.json({});
        },
      },
    ];

    for (const c of cases) {
      const fakeHome = await mkdtemp(join(tmpdir(), "fabdesk-incompat-probe-"));
      const fakeServer = Bun.serve({ port: 0, fetch: c.fetch });
      try {
        await writeFile(
          join(fakeHome, "daemon.json"),
          JSON.stringify({
            host: "127.0.0.1",
            port: fakeServer.port,
            pid: process.pid,
            token: crypto.randomUUID(),
            version: VERSION,
            startedAt: new Date().toISOString(),
            channel: "public",
            authMode: "local",
            runtimeId: "expected-runtime-id-0123456789",
          }),
        );
        const proc = Bun.spawn(
          [process.execPath, "run", join(import.meta.dir, "../src/main.ts"), "mcp", "--data-dir", fakeHome],
          { stderr: "pipe", stdout: "pipe" },
        );
        const code = await proc.exited;
        const stderr = await new Response(proc.stderr).text();
        expect(code).toBe(2);
        expect(stderr).toMatch(/incompatible|second writer/i);
      } finally {
        fakeServer.stop(true);
      }
    }
  }, 30_000);

  test("conflicting FABDESK_MCP_MODE=review and --mode edit agree on review across standalone and proxied daemon", async () => {
    const standaloneConflict = await connectStandalone({ FABDESK_MCP_MODE: "review" }, ["--mode", "edit"]);
    const proxiedConflict = await connect(["--mode", "edit"], false, "conflict-mode-agent", {
      FABDESK_MCP_MODE: "review",
    });
    try {
      const [sTools, pTools, sStatus, pStatus] = await Promise.all([
        standaloneConflict.listTools(),
        proxiedConflict.listTools(),
        standaloneConflict.callTool({ name: "fabplane_status", arguments: {} }),
        proxiedConflict.callTool({ name: "fabplane_status", arguments: {} }),
      ]);
      const sNames = sTools.tools.map((t) => t.name).sort();
      const pNames = pTools.tools.map((t) => t.name).sort();
      expect(pNames).toEqual(sNames);
      expect(sNames).not.toContain("pcb_place");
      expect((sStatus.structuredContent as Record<string, any>)["access"]).toBe("review");
      expect((pStatus.structuredContent as Record<string, any>)["access"]).toBe("review");
    } finally {
      await Promise.all([
        standaloneConflict.close().catch(() => {}),
        proxiedConflict.close().catch(() => {}),
      ]);
    }
  }, 60_000);
});
