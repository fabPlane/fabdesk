// Exercise the actual stdio server, without running commands from project files.
import { realpathSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export async function checkProject(launcher, directory) {
  const project = realpathSync(directory);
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
    if (result.isError || status?.runtime !== "standalone" || status.access !== "edit" ||
        status.project?.dir !== project || !tools.some(tool => tool.name === "circuit_build")) {
      throw new Error("Expected a standalone, editable fabPlane project at " + project);
    }
    console.log("OK  MCP standalone edit — " + project);
  } finally {
    await client.close();
  }
}
