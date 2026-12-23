// Exercise the actual stdio server, without running commands from project files.
import { readFileSync, realpathSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export async function checkProject(launcher, directory, action = "doctor", name, input) {
  // On Windows, JS realpath can retain an 8.3 alias such as RUNNER~1
  // while the native server reports the full path to the same directory.
  const project = realpathSync.native(directory);
  const client = new Client({ name: "fabplane-doctor", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [launcher, ...(action === "doctor" ? ["--standalone"] : []), "--project", project],
      env: process.env,
      stderr: "inherit",
    }));
    const { tools } = await client.listTools();
    const result = await client.callTool({ name: "fabplane_status", arguments: {} });
    const status = result.structuredContent;
    if (result.isError || !status) throw new Error("fabplane_status failed for " + project);
    if (action === "doctor" && (status.runtime !== "standalone" || status.access !== "edit"))
      throw new Error(`Expected standalone edit access, got ${status.runtime} ${status.access}`);
    const actual = status.project?.dir;
    if (!actual || realpathSync.native(actual) !== project)
      throw new Error(`Expected project ${project}, got ${actual ?? "no project"}`);
    if (action === "doctor" && !tools.some(tool => tool.name === "circuit_build"))
      throw new Error("circuit_build is unavailable for " + project);
    if (action === "doctor") {
      console.log("OK  MCP standalone edit — " + project);
      return;
    }
    if (action === "tools" && !name) {
      console.log(JSON.stringify(tools.map(tool => tool.name)));
      return;
    }
    const tool = tools.find(tool => tool.name === name);
    if (!tool) throw Error("Unknown MCP tool: " + name);
    if (action === "tools") {
      console.log(JSON.stringify({ description: tool.description, inputSchema: tool.inputSchema }));
      return;
    }
    const args = JSON.parse(input?.startsWith("@")
      ? readFileSync(input.slice(1), "utf8").replace(/^\uFEFF/, "")
      : input ?? "{}");
    if (!args || Array.isArray(args) || typeof args !== "object") throw Error("Expected a JSON object");
    const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 1830000 });
    if (response.isError) throw Error(JSON.stringify(response.content));
    console.log(JSON.stringify(response.structuredContent ?? response.content));
  } finally {
    await client.close();
  }
}
