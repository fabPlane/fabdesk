import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { projectMcpIgnores, writeProjectMcp } from "./project-mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Exercise the actual stdio server without running commands from project files.
async function checkProject(directory: string, action = "doctor", name?: string, input?: string) {
  // On Windows, JS realpath can retain an 8.3 alias such as RUNNER~1
  // while the native server reports the full path to the same directory.
  const project = realpathSync.native(directory);
  const client = new Client({ name: "fabplane-doctor", version: "1" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [
          "mcp-cli",
          "--standalone",
          ...(action === "init" ? ["--mode", "edit"] : []),
          "--project",
          project,
        ],
        env: { ...process.env } as Record<string, string>,
        stderr: "inherit",
      }),
    );
    if (action === "init") {
      const result = await client.callTool({ name: "project_create", arguments: {} });
      if (result.isError) throw Error(JSON.stringify(result.content));
      return;
    }
    const { tools } = await client.listTools();
    const result = await client.callTool({ name: "fabplane_status", arguments: {} });
    const status = result.structuredContent as
      | { runtime?: string; access?: string; project?: { dir?: string } }
      | undefined;
    if (result.isError || !status) throw new Error("fabplane_status failed for " + project);
    if (status.runtime !== "standalone" || status.access !== "edit")
      throw new Error(`Expected standalone edit access, got ${status.runtime} ${status.access}`);
    const actual = status.project?.dir;
    if (!actual || realpathSync.native(actual) !== project)
      throw new Error(`Expected project ${project}, got ${actual ?? "no project"}`);
    if (!tools.some((tool) => tool.name === "circuit_build"))
      throw new Error("circuit_build is unavailable for " + project);
    if (action === "doctor") {
      console.log("OK  MCP standalone edit — " + project);
      return;
    }
    if (action === "tools" && !name) {
      console.log(JSON.stringify(tools.map((tool) => tool.name)));
      return;
    }
    const tool = tools.find((tool) => tool.name === name);
    if (!tool) throw Error("Unknown MCP tool: " + name);
    if (action === "tools") {
      console.log(JSON.stringify({ description: tool.description, inputSchema: tool.inputSchema }));
      return;
    }
    const args = JSON.parse(
      input?.startsWith("@")
        ? readFileSync(input.slice(1), "utf8").replace(/^\uFEFF/, "")
        : (input ?? "{}"),
    );
    if (!args || Array.isArray(args) || typeof args !== "object")
      throw Error("Expected a JSON object");
    const response = await client.callTool({ name: tool.name, arguments: args }, undefined, {
      timeout: 1830000,
    });
    if (response.isError) throw Error(JSON.stringify(response.content));
    console.log(JSON.stringify(response.structuredContent ?? response.content));
  } finally {
    await client.close();
  }
}

export async function runMcpCli(
  args: string[],
  main: (argv: string[]) => Promise<number>,
): Promise<number> {
  const runtime = process.execPath;
  const env = process.env;
  if (args[0] === "--help") {
    console.log(
      [
        "fabplane-mcp [--standalone] [--mode review|edit] [--project <path>]",
        "fabplane-mcp doctor [project]         Check engines and optional standalone edit access",
        "fabplane-mcp tools <project> [name]  List tools or show a tool schema",
        "fabplane-mcp call <project> <name> [JSON|@file]  Call a standalone MCP tool",
        "fabplane-mcp init <new-directory>     Create an editable project",
      ].join("\n"),
    );
    return 0;
  }
  // The packaged backend also supplies Desktop's libraries and router.
  const pcb = resolve(runtime, "../../pcb");
  const manifest = join(pcb, "bundle.json");
  if (existsSync(manifest)) {
    const { footprints, symbols, freerouting } = JSON.parse(readFileSync(manifest, "utf8"));
    if (footprints) env.KICAD_FOOTPRINT_DIR ||= join(pcb, footprints);
    if (symbols) env.KICAD_SYMBOL_DIR ||= join(pcb, symbols);
    if (!env.FREEROUTING_JAR && freerouting?.jar) {
      env.FREEROUTING_JAR = join(pcb, freerouting.jar);
      env.FABDESK_BUNDLED_FREEROUTING_VERSION = freerouting.version;
    }
    if (!env.FP_PCB_JAVA && !env.FREEROUTING_JAVA && freerouting?.java)
      env.FABDESK_FREEROUTING_JAVA ||= join(pcb, freerouting.java);
  }
  if (args[0] === "tools" || args[0] === "call") {
    const [action, directory, name, input] = args;
    if (!directory || (action === "tools" ? args.length > 3 : !name || args.length > 4)) {
      console.error("Expected tools <project> [name] or call <project> <name> [JSON|@file]");
      return 2;
    }
    try {
      await checkProject(directory, action, name, input);
    } catch (error) {
      console.error(String(error));
      return 1;
    }
    return 0;
  }
  if (args[0] === "doctor") {
    if (args.length > 2) {
      console.error("Usage: fabplane-mcp doctor [project]");
      return 2;
    }
    let ok = true;
    for (const engine of ["kicad", "kicad-libraries", "freerouting"]) {
      const result = spawnSync(runtime, ["engine", "verify", engine, "--json"], {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
      });
      if (result.error) throw result.error;
      const verification = result.stdout && JSON.parse(result.stdout).results?.[0];
      const passed = result.status === 0 && verification?.ok;
      console.log(
        `${passed ? "OK" : "FAIL"}  ${engine} — ${verification?.detail ?? "verification failed"}`,
      );
      if (!passed) ok = false;
    }
    // A stock CLI can pass version checks while lacking native editing.
    const list = spawnSync(runtime, ["engine", "list", "--json"], { env, encoding: "utf8" });
    if (list.status !== 0 || !JSON.parse(list.stdout).kicad?.bridgeCompatible) {
      console.error(
        "Live editing needs KiCad api-server support. Check KICAD_CLI and the system libraries listed in README.md.",
      );
      ok = false;
    }
    if (ok && args[1]) {
      try {
        await checkProject(args[1]);
      } catch (error) {
        console.error("FAIL  MCP —", String(error));
        ok = false;
      }
    }
    return ok ? 0 : 1;
  }
  if (args[0] === "init") {
    if (args.length !== 2 || !args[1] || args[1].startsWith("-")) {
      console.error("Usage: fabplane-mcp init <new-directory>");
      return 2;
    }
    if (env.FABDESK_MCP_MODE && env.FABDESK_MCP_MODE !== "edit") {
      console.error("Project creation requires edit access.");
      return 2;
    }
    const dir = resolve(args[1]);

    if (existsSync(dir)) {
      console.error("Choose a new directory. Existing projects are never overwritten.");
      return 2;
    }
    mkdirSync(dir, { mode: 0o700 });
    try {
      await checkProject(dir, "init");
    } catch (error) {
      // Only remove the directory if setup rolled back and it is still empty.
      try {
        rmdirSync(dir);
      } catch {}
      throw error;
    }
    writeFileSync(join(dir, ".gitignore"), ".fabdesk/\nrenders/\nexports/\n" + projectMcpIgnores, {
      flag: "wx",
    });
    const config = writeProjectMcp(dir, runtime, ["mcp-cli", "--standalone", "--mode", "edit"]);
    console.log(
      process.stdout.isTTY ? "Created fabPlane project in " + dir : JSON.stringify(config, null, 2),
    );
    return 0;
  }
  return main(["mcp", ...args]);
}
