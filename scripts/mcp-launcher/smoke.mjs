import { host, platform } from "./targets.mjs";
import { exerciseDesign } from "./design.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, realpath, copyFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const resources = resolve(process.argv[2]);
const layout = platform(host);
const cwd = await realpath(await mkdtemp(join(tmpdir(), "MCP clean install ")));
const launcher = join(cwd, ".local/bin/fabplane-mcp");
const board = join(await mkdtemp(join(cwd, "design ")), "demo board.kicad_pcb");
const env = {
  ...(process.platform === "linux" && process.env.MCP_TEST_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.MCP_TEST_LIBRARY_PATH } : {}),
  ...(process.platform === "linux" && process.env.MCP_TEST_FONTCONFIG_FILE ? { FONTCONFIG_FILE: process.env.MCP_TEST_FONTCONFIG_FILE } : {}),
  PATH: "/usr/bin:/bin", HOME: cwd, FABDESK_HOME: join(cwd, "profile"),
  FABDESK_OFFLINE: "1", FABDESK_TELEMETRY_ENABLED: "false",
  FABDESK_PROJECTS_DIR: join(cwd, "projects"),
};
try {
  execFileSync(join(resources, "core", layout.core), ["install-mcp"], {cwd, env});
  await designSmoke(cwd, env);
  await copyFile("apps/core/test/fixtures/reference-offline-board.kicad_pcb", board);
  const before = await readFile(board);
  for (let i = 0; i < 6; i++) {
    const client = new Client({ name: "packed-smoke", version: "1" });
    const transport = new StdioClientTransport({
      command: launcher, args: [
        ...(i === 0 ? [] : ["--standalone"]), "--mode", "review", "--data-dir", join(cwd, "data"), "--project", board],
      cwd, env: { ...env, FABDESK_DISABLE_KICAD_CLI: "1", FABDESK_LAZY_BRIDGE: "0" }, stderr: "inherit",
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
      assert.equal(status.runtime, "standalone");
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
  await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
}

// Only the installed command and package assets are used by the server.
// Explicit provenance checks prevent accidentally testing the host's CLI.
async function designSmoke(cwd, env) {
  const command = launcher;
  const project = join(cwd, "new board");
  const root = join(resources, "pcb");
  const doctor = execFileSync(command, ["doctor"], { cwd, env, encoding: "utf8" });
  assert(doctor.includes(join(resources, layout.cli)), doctor);
  assert(doctor.includes(join(root, layout.java)), doctor);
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

  await exerciseDesign({ runtime: "standalone", config, cwd, env, cli: join(resources, layout.cli), project });
}
