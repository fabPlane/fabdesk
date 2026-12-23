// Run with Bun from the repo root. Use the same PCB supervisor, daemon options
// and generated project MCP command as Desktop, without an Electron display.
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { PcbSupervisor, resolvePcbBackend } from "../../apps/desktop/src/main/pcb-supervisor";
import { host, platform } from "./targets.mjs";
import { exerciseDesign } from "./design.mjs";

const cwd = await realpath(await mkdtemp(join(tmpdir(), "Desktop MCP ")));
const command = resolve("apps/core/dist", host, platform(host).core);
const handshake = join(cwd, "daemon.json");
const env = {
  ...process.env, FABDESK_OFFLINE: "1", FABDESK_TELEMETRY_ENABLED: "false",
  FABDESK_HOME: join(cwd, "profile"), FABDESK_PROJECTS_DIR: join(cwd, "boards"),
  FABDESK_FP_PCB_BUNDLE: resolve("dist/pcb", host, "bundle.json"),
};
const supervisor = new PcbSupervisor(resolvePcbBackend({
  packaged: true, resourcesPath: cwd, coreExecutable: command, supervisedBy: "desktop", env,
}));
let daemon;
try {
  const pcb = await supervisor.start();
  daemon = Bun.spawn([command, "serve", "--port", "0", "--handshake-file", handshake, "--parent-pid", String(process.pid)], {
    cwd, env: { ...env, ...pcb }, stdout: "inherit", stderr: "inherit",
  });
  for (let i = 0; i < 300 && !await Bun.file(handshake).exists(); i++) {
    if (daemon.exitCode !== null) throw Error("Desktop daemon exited during startup");
    await Bun.sleep(100);
  }
  const { port, token } = JSON.parse(await readFile(handshake, "utf8"));
  const response = await fetch("http://127.0.0.1:" + port + "/projects", {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ name: "Desktop native test" }),
  });
  if (!response.ok) throw Error(await response.text());
  const { path: project } = await response.json();
  const config = JSON.parse(await readFile(join(project, ".mcp.json"), "utf8"));
  await exerciseDesign({ runtime: "daemon", config, cwd, env, cli: pcb.KICAD_CLI, project });
} finally {
  if (daemon) {
    daemon.kill();
    await daemon.exited;
  }
  await supervisor.stop();
  await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
}
