// For locally generated build outputs only. Exercise the agent instructions verbatim.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

const cwd = resolve(process.argv[2]);
const instructions = readFileSync(join(cwd, "INSTALL.md"), "utf8");
assert(instructions.includes("node setup.cjs"));
const home = realpathSync(mkdtempSync(join(tmpdir(), "MCP agent ")));
try {
  const script = join(cwd, "setup.cjs");
  const project = join(home, "First LED board");
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, FABDESK_HOME: join(home, "data"),
    FABDESK_PROJECTS_DIR: join(home, "projects"), FABDESK_OFFLINE: "1", FABDESK_TELEMETRY_ENABLED: "false",
  };
  // Keep the original input (including Windows short names) and expect the canonical path.
  const run = () => execFileSync(process.execPath, [script, project], { cwd, env, encoding: "utf8" });
  const output = run();
  assert(output.includes("OK  MCP standalone edit — " + realpathSync.native(project)));
  const { launcher } = JSON.parse(output.trim().split("\n").at(-1));
  const invoke = (command, ...args) => JSON.parse(execFileSync(process.execPath,
    [launcher, command, project, ...args], { env, encoding: "utf8" }));
  assert(invoke("tools").includes("circuit_build"));
  assert(invoke("tools", "circuit_build").inputSchema.properties.showSchema);
  assert.equal(invoke("call", "fabplane_status").access, "edit");
  const file = join(home, "input arguments.json");
  writeFileSync(file, '\uFEFF{"showSchema":true}');
  const { example } = invoke("call", "circuit_build", "@" + file);
  assert(example.netlist && example.board);
  writeFileSync(file, JSON.stringify({ source: example }));
  invoke("call", "circuit_build", "@" + file);
  writeFileSync(file, JSON.stringify({ kinds: ["components", "pads"] }));
  const pcb = invoke("call", "pcb_inspect", "@" + file);
  assert.equal(pcb.results.components.total, 1);
  assert.equal(pcb.results.pads.total, 2);
  const snapshot = () => ["fabdesk.json", ".mcp.json", ".codex/config.toml", "board.kicad_pcb"]
    .map(file => readFileSync(join(project, file), "utf8"));
  const before = snapshot();
  assert(run().includes("OK  MCP standalone edit — " + realpathSync.native(project)));
  assert.deepEqual(snapshot(), before);
  console.log("Agent installation and repeat setup passed");
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
