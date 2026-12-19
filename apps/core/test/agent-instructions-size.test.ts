import { expect, test } from "bun:test";
import { renderAgentsMd, MCP_SERVER_NAME } from "@fabdesk/agents";
import { createV2Registry, v2ToolsMarkdown } from "@fabdesk/tools";

test("v2 agent instructions stay compact and well below the size budget", () => {
  const md = renderAgentsMd({
    projectName: "Agent Test",
    toolsMarkdown: v2ToolsMarkdown(createV2Registry()),
    v2Mode: true,
    bundledRouter: true,
    fabdeskCli: "/opt/fabplane/resources/bin/fabpcb",
    kicadCli: "/mock/kicad-cli",
    shellExecutables: { python3: "/usr/bin/python3", rg: "/usr/bin/rg", bun: "/usr/local/bin/bun" },
    sketches: [],
    board: { layers: 2 },
    mcpServerName: MCP_SERVER_NAME,
  });
  expect(Buffer.byteLength(md)).toBeLessThan(2300);
  expect(md).not.toContain("| Tool | Purpose |");
  expect(md).toContain("Fabdesk v2 MCP tools");
  expect(md).not.toContain("load_toolset");
  expect(md).not.toContain("capability_search");
});
