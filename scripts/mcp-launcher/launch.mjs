#!/usr/bin/env node
import { host, platform } from "./targets.mjs";
import { projectMcpIgnores, writeProjectMcp } from "./project-mcp.mjs";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { basename, join, resolve } from "node:path";

const layout = platform(host);
const runtime = fileURLToPath(new URL(layout.core, import.meta.url));
const expected = readFileSync(new URL("./runtime.sha256", import.meta.url), "utf8").trim();
const hash = createHash("sha256");
for await (const chunk of createReadStream(runtime)) hash.update(chunk);
if (hash.digest("hex") !== expected) {
  console.error("fabPlane runtime checksum mismatch. Reinstall the MCP package.");
  process.exit(1);
}
// All paths are relative to the installed package, even when npx launches
// from a project elsewhere. Only the child inherits these defaults.
const env = { ...process.env };
const engines = fileURLToPath(new URL("./engines/", import.meta.url));
const bundled = existsSync(join(engines, "versions.json"));
if (bundled) {
  const { freerouting } = JSON.parse(readFileSync(join(engines, "versions.json"), "utf8"));
  env.FABDESK_BUNDLED_KICAD ||= join(engines, "kicad");
  env.KICAD_FOOTPRINT_DIR ||= join(engines, "libraries/footprints");
  env.KICAD_SYMBOL_DIR ||= join(engines, "libraries/symbols");
  if (!env.FREEROUTING_JAR) {
    env.FREEROUTING_JAR = join(engines, "freerouting", `freerouting-${freerouting}.jar`);
    env.FABDESK_BUNDLED_FREEROUTING_VERSION = freerouting;
  }
  if (!env.FP_PCB_JAVA && !env.FREEROUTING_JAVA && !env.FABDESK_FREEROUTING_JAVA)
    env.FABDESK_FREEROUTING_JAVA = join(engines, layout.java);
}

const args = process.argv.slice(2);
if (args[0] === "--help") {
  console.log([
    "fabplane-mcp [--standalone] [--mode review|edit] [--project <path>]",
    "fabplane-mcp doctor [project]         Check engines and optional standalone edit access",
    "fabplane-mcp tools <project> [name]  List tools or show a tool schema",
    "fabplane-mcp call <project> <name> [JSON|@file]  Call a standalone MCP tool",
    ...(bundled ? ["fabplane-mcp init <new-directory>     Create an editable project"] : []),
  ].join("\n"));
  process.exit(0);
}
if (args[0] === "tools" || args[0] === "call") {
  const [action, directory, name, input] = args;
  if (!directory || (action === "tools" ? args.length > 3 : !name || args.length > 4)) {
    console.error("Expected tools <project> [name] or call <project> <name> [JSON|@file]");
    process.exit(2);
  }
  try {
    const { checkProject } = await import("./check-project.mjs");
    await checkProject(fileURLToPath(import.meta.url), directory, action, name, input);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  process.exit(0);
}
if (args[0] === "doctor") {
  if (args.length > 2) {
    console.error("Usage: fabplane-mcp doctor [project]");
    process.exit(2);
  }
  let ok = true;
  for (const engine of ["kicad", "kicad-libraries", "freerouting"]) {
    const result = spawnSync(runtime, ["engine", "verify", engine, "--json"], {
      env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
    });
    if (result.error) throw result.error;
    const verification = result.stdout && JSON.parse(result.stdout).results?.[0];
    const passed = result.status === 0 && verification?.ok;
    console.log(`${passed ? "OK" : "FAIL"}  ${engine} — ${verification?.detail ?? "verification failed"}`);
    if (!passed) ok = false;
  }
  // A stock CLI can pass version checks while lacking native editing.
  const list = spawnSync(runtime, ["engine", "list", "--json"], { env, encoding: "utf8" });
  if (list.status !== 0 || !JSON.parse(list.stdout).kicad?.bridgeCompatible) {
    console.error("Live editing needs KiCad api-server support. Check KICAD_CLI and the system libraries listed in README.md.");
    ok = false;
  }
  if (ok && args[1]) {
    try {
      const { checkProject } = await import("./check-project.mjs");
      await checkProject(fileURLToPath(import.meta.url), args[1]);
    } catch (error) {
      console.error("FAIL  MCP —", error.message);
      ok = false;
    }
  }
  process.exit(ok ? 0 : 1);
}
if (args[0] === "init") {
  if (args.length !== 2 || !args[1] || args[1].startsWith("-")) {
    console.error("Usage: fabplane-mcp init <new-directory>");
    process.exit(2);
  }
  if (!bundled || (env.FABDESK_MCP_MODE && env.FABDESK_MCP_MODE !== "edit")) {
    console.error("Project creation requires the full package and edit access.");
    process.exit(2);
  }
  const dir = resolve(args[1]);
  const pcb = readFileSync(join(engines, "blank.kicad_pcb"), "utf8");
  const sch = readFileSync(join(engines, "blank.kicad_sch"), "utf8");
  if (existsSync(dir)) {
    console.error(`Already exists: ${dir}. Choose a new directory. Existing projects are never overwritten.`);
    process.exit(2);
  }
  // Never turn an existing external KiCad project into an editable one.
  mkdirSync(dir, { mode: 0o700 });
  const write = (name, text) => writeFileSync(join(dir, name), text + "\n", { flag: "wx" });
  const now = new Date().toISOString();
  write("board.kicad_pro", "{}");
  write("board.kicad_pcb", pcb);
  write("board.kicad_sch", sch.replace("11111111-1111-4111-8111-111111111111", randomUUID()));
  write(".gitignore", ".fabdesk/\nrenders/\nexports/\n" + projectMcpIgnores.trimEnd());
  write("fabdesk.json", JSON.stringify({
    schema: 1, id: `prj_${randomUUID()}`, name: basename(dir), board: {}, createdAt: now, updatedAt: now,
  }, null, 2));
  const config = writeProjectMcp(dir, process.execPath, [fileURLToPath(import.meta.url), "--standalone", "--mode", "edit"]);
  if (process.stdout.isTTY) {
    const cdArg = /\s/.test(args[1]) ? JSON.stringify(args[1]) : args[1];
    console.log([
      `Created fabPlane project in ${dir}`,
      "Next steps:",
      `  cd ${cdArg}`,
      "  claude   # or: codex",
      '  Ask your agent to run fabplane_status',
    ].join("\n"));
  } else {
    console.log(JSON.stringify(config, null, 2));
  }
  process.exit(0);
}
const child = spawn(runtime, ["mcp", ...args], { env, stdio: "inherit" });
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => child.kill(signal));
}
child.once("error", error => {
  console.error("Unable to start fabPlane MCP:", error.message);
  process.exitCode = 1;
});
child.once("exit", (code, signal) => {
  process.exitCode = code ?? ({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal] ?? 1);
});
