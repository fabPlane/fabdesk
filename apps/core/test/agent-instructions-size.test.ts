import { expect, test } from "bun:test";
import { renderAgentsMd, MCP_SERVER_NAME } from "@fabdesk/agents";
import { createRegistry, toolsMarkdown } from "@fabdesk/tools";

test("production tool discovery leaves the board entry map below its size budget", () => {
  const md = renderAgentsMd({
    projectName: "Agent Test",
    toolsMarkdown: toolsMarkdown(createRegistry()),
    boardWorkflow: true,
    fabdeskCli: "/opt/fabplane/resources/bin/fabpcb",
    kicadCli: "/mock/kicad-cli",
    shellExecutables: { python3: "/usr/bin/python3", rg: "/usr/bin/rg", bun: "/usr/local/bin/bun" },
    sketches: [],
    board: { layers: 2 },
    mcpServerName: MCP_SERVER_NAME,
  });
  console.log(`Generated instructions: ${md.length} characters; margin ${9000-md.length} below 9000.`);
  expect(md.length).toBeLessThan(9000);
  expect(md).toContain("fabdesk://docs/board-workflow");
});
