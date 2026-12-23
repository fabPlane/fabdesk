import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, copyFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const tarball = resolve(process.argv[2]);
const cwd = await mkdtemp(join(tmpdir(), "MCP clean install "));
const board = join(await mkdtemp(join(cwd, "design ")), "demo board.kicad_pcb");
const env = {
  PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: cwd, npm_config_cache: join(cwd, "cache"),
  npm_config_offline: "true", npm_config_update_notifier: "false", FABDESK_OFFLINE: "1", FABDESK_TELEMETRY_ENABLED: "false",
  FABDESK_PROJECTS_DIR: join(cwd, "projects"),
};
try {
  const startInstall = performance.now();
  execFileSync("npm", ["install", "--prefix", cwd, "--ignore-scripts", "--no-audit", "--offline", tarball], { cwd, env });
  console.log({ installMs: Math.round(performance.now() - startInstall) });
  if (!process.argv.includes("--lite")) await designSmoke(cwd, env);
  await copyFile(join(cwd, "node_modules/@fabplane/mcp/example.kicad_pcb"), board);
  const before = await readFile(board);
  for (let i = 0; i < 6; i++) {
    const client = new Client({ name: "packed-smoke", version: "1" });
    const transport = new StdioClientTransport({
      command: "npx", args: ["-y", "@fabplane/mcp",
        "--standalone", "--mode", "review", "--data-dir", join(cwd, "data"), "--project", board],
      cwd, env: { ...env, FABDESK_DISABLE_KICAD_CLI: "1" }, stderr: "inherit",
    });
    const start = performance.now();
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      const elapsed = Math.round(performance.now() - start);
      assert(!tools.some(t => t.name === "pcb_place"));
      async function call(name, args = {}) {
        const r = await client.callTool({ name, arguments: args });
        assert(!r.isError, JSON.stringify(r.content));
        return r.structuredContent;
      }
      const status = await call("fabplane_status");
      assert.equal(status.capabilities.kicadCli.state, "missing");
      assert.match(status.capabilities.kicadCli.manualSetup.configure, /KICAD_CLI/);
      const pcb = await call("pcb_inspect", { kinds: ["components", "pads", "unrouted"] });
      assert.equal(pcb.reader, "file");
      assert.deepEqual(pcb.results.components.rows.map(r => r.ref).sort(), ["D1", "J1", "R1", "R2", "R3"]);
      assert.equal(pcb.results.pads.total, 10);
      assert.deepEqual(pcb.copperLayers, ["F.Cu", "B.Cu"]);
      assert(pcb.unavailable.unrouted);
      const drc = await client.callTool({ name: "board_check", arguments: { drc: true, erc: false } });
      assert(drc.isError);
      assert.match(JSON.stringify(drc.content), /KICAD_CLI/);
      const bom = await call("bom_extract");
      assert.equal(bom.bomKind, "board-inventory");
      assert.equal(bom.cartSyncAllowed, false);
      assert.deepEqual(bom.lines.map(l => l.refs.length).sort(), [1, 1, 1, 2]);
      assert.deepEqual(await readFile(board), before);
      console.log({ run: i + 1, discoveryMs: elapsed, tools: tools.length, inventoryLines: bom.lines.length });
    } finally {
      await client.close();
    }
  }
} finally {
  await rm(cwd, { recursive: true, force: true });
}

// Only the installed command and package assets are used by the server.
// Explicit provenance checks prevent accidentally testing the host's CLI.
async function designSmoke(cwd, env) {
  const command = join(cwd, "node_modules/.bin/fabplane-mcp");
  const project = join(cwd, "new board");
  const root = join(cwd, "node_modules/@fabplane/mcp/engines");
  const doctor = execFileSync(command, ["doctor"], { cwd, env, encoding: "utf8" });
  assert(doctor.includes(join(root, "kicad/kicad-cli")), doctor);
  assert(doctor.includes(join(root, "freerouting/jre/bin/java")), doctor);
  execFileSync(command, ["init", project], { cwd, env });
  const config = JSON.parse(await readFile(join(project, ".mcp.json"), "utf8"));
  assert.match(await readFile(join(project, ".codex/config.toml"), "utf8"), /\[mcp_servers\.fabplane\]/);
  const verified = execFileSync(command, ["doctor", project], { cwd, env, encoding: "utf8" });
  assert(verified.includes("OK  MCP standalone edit — " + project), verified);
  const restricted = spawnSync(command, ["doctor", project], {
    cwd, env: { ...env, FABDESK_MCP_MODE: "review" }, encoding: "utf8",
  });
  assert.equal(restricted.status, 1);
  assert.match(restricted.stderr, /FAIL  MCP/);
  const manifest = await readFile(join(project, "fabdesk.json"));
  assert.equal(spawnSync(command, ["init", project], { cwd, env }).status, 2);
  assert.deepEqual(await readFile(join(project, "fabdesk.json")), manifest);

  const client = new Client({ name: "standalone-design", version: "1" });
  const transport = new StdioClientTransport({
    ...config.mcpServers.fabplane,
    cwd, env, stderr: "pipe",
  });
  transport.stderr?.resume();
  async function call(name, args = {}) {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
    assert(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  }
  try {
    await client.connect(transport);
    const status = await call("fabplane_status");
    assert.equal(status.runtime, "standalone");
    assert.equal(status.access, "edit");
    assert.equal(status.capabilities.kicadCli.path, join(root, "kicad/kicad-cli"));
    assert.equal(status.capabilities.routers.freerouting.state, "on_demand");
    for (const [kind, query, id] of [
      ["symbol", "Device:R", "Device:R"],
      ["footprint", "R_0603_1608Metric", "Resistor_SMD:R_0603_1608Metric"],
    ]) {
      const { hits } = await call("parts_search", { kind, query });
      assert(hits.some(hit => hit.libId === id), id);
    }
    const { example } = await call("circuit_build", { showSchema: true });
    example.netlist.components.push({ ...example.netlist.components[0], ref: "R2" });
    example.netlist.nets = ["1", "2"].map(pin => ({
      name: "SIG" + pin, nodes: ["R1", "R2"].map(ref => ({ ref, pin })),
    }));
    await call("circuit_build", { source: example });
    const placed = await call("pcb_inspect", { kinds: ["components"] });
    await call("pcb_place", {
      expectedSourceSha256: placed.savedRevision,
      placements: [
        { reference: "R1", position: { x: 10, y: 10 } },
        { reference: "R2", position: { x: 20, y: 10 } },
      ],
    });
    const pcb = await call("pcb_inspect", { kinds: ["components", "pads"] });
    assert.equal(pcb.reader, "bridge");
    assert.equal(pcb.results.components.total, 2);
    assert.equal(pcb.results.pads.total, 4);
    assert.equal((await call("fabplane_status")).capabilities.routers.freerouting.ready, true);
    const check = () => call("board_check", { drc: true, erc: true });
    const before = await check();
    assert.equal(before.drc.counts.unconnected, 2);
    await call("board_route", { router: "freerouting", adopt: "if_better", freeroutingPasses: 12, timeoutSeconds: 120 });
    const after = await check();
    assert.equal(after.drc.counts.unconnected, 0);
    assert.equal(after.drc.counts.errors, 0);
    assert.equal(after.erc.counts.errors, 0);
    console.log({ standalone: true, drc: after.drc.counts, erc: after.erc.counts });
  } finally {
    await client.close();
  }
}
