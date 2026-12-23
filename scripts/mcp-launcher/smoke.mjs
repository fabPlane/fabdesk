import { execFileSync } from "node:child_process";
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
  FABDESK_DISABLE_KICAD_CLI: "1", FABDESK_PROJECTS_DIR: join(cwd, "projects"),
};
try {
  const startInstall = performance.now();
  execFileSync("npm", ["install", "--prefix", cwd, "--ignore-scripts", "--no-audit", "--offline", tarball], { cwd, env });
  console.log({ installMs: Math.round(performance.now() - startInstall) });
  await copyFile(join(cwd, "node_modules/@fabplane/mcp/example.kicad_pcb"), board);
  const before = await readFile(board);
  for (let i = 0; i < 6; i++) {
    const client = new Client({ name: "packed-smoke", version: "1" });
    const transport = new StdioClientTransport({
      command: "npx", args: ["-y", "@fabplane/mcp",
        "--standalone", "--mode", "review", "--data-dir", join(cwd, "data"), "--project", board],
      cwd, env, stderr: "inherit",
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
