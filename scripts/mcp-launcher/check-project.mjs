// Exercise the actual stdio server, without running commands from project files.
import { realpathSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export async function checkProject(launcher, directory) {
  // On Windows, JS realpath can retain an 8.3 alias such as RUNNER~1
  // while the native server reports the full path to the same directory.
  const project = realpathSync.native(directory);
  const client = new Client({ name: "fabplane-doctor", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [launcher, "--standalone", "--project", project],
      env: process.env,
      stderr: "inherit",
    }));
    const { tools } = await client.listTools();
    const result = await client.callTool({ name: "fabplane_status", arguments: {} });
    const status = result.structuredContent;
    if (result.isError || !status) throw new Error("fabplane_status failed for " + project);
    if (status.runtime !== "standalone" || status.access !== "edit")
      throw new Error(`Expected standalone edit access, got ${status.runtime} ${status.access}`);
    const actual = status.project?.dir;
    if (!actual || realpathSync.native(actual) !== project)
      throw new Error(`Expected project ${project}, got ${actual ?? "no project"}`);
    if (!tools.some(tool => tool.name === "circuit_build"))
      throw new Error("circuit_build is unavailable for " + project);
    console.log("OK  MCP standalone edit — " + project);
  } finally {
    await client.close();
  }
}
