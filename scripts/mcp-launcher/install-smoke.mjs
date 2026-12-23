// For locally generated build outputs only. Exercise the agent instructions verbatim.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

const cwd = resolve(process.argv[2]);
const instructions = readFileSync(join(cwd, "INSTALL.md"), "utf8");
const code = instructions.match(/```js\r?\n([\s\S]+?)```/)?.[1];
assert(code);
const home = realpathSync(mkdtempSync(join(tmpdir(), "MCP agent ")));
try {
  const script = join(home, "setup.cjs");
  const project = join(home, "First LED board");
  writeFileSync(script, code);
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, FABDESK_HOME: join(home, "data"),
    FABDESK_PROJECTS_DIR: join(home, "projects"), FABDESK_OFFLINE: "1", FABDESK_TELEMETRY_ENABLED: "false",
  };
  // Keep the original input (including Windows short names) and expect the canonical path.
  const run = () => execFileSync(process.execPath, [script, project], { cwd, env, encoding: "utf8" });
  assert(run().includes("OK  MCP standalone edit — " + realpathSync.native(project)));
  const snapshot = () => ["fabdesk.json", ".mcp.json", ".codex/config.toml", "board.kicad_pcb"]
    .map(file => readFileSync(join(project, file), "utf8"));
  const before = snapshot();
  assert(run().includes("OK  MCP standalone edit — " + realpathSync.native(project)));
  assert.deepEqual(snapshot(), before);
  console.log("Agent installation and repeat setup passed");
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
