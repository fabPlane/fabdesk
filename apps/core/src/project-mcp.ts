import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const projectMcpIgnores = "/.mcp.json\n/.codex/config.toml\n";

/** Only for newly created projects. Leave client trust and user-wide configuration alone. */
export function writeProjectMcp(dir: string, command: string, prefix: string[]) {
  const args = [...prefix, "--project", dir];
  const config = { mcpServers: { fabplane: { command, args } } };
  const write = (path: string, data: string) =>
    writeFileSync(join(dir, path), data, { flag: "wx", mode: 0o600 });
  write(".mcp.json", JSON.stringify(config, null, 2) + "\n");
  // Never follow an existing .codex symlink or merge into user settings.
  mkdirSync(join(dir, ".codex"), { mode: 0o700 });
  write(".codex/config.toml", [
    "[mcp_servers.fabplane]",
    `command = ${JSON.stringify(command)}`,
    `args = ${JSON.stringify([...args, "--tool-timeout", "1830"])}`,
    "tool_timeout_sec = 1830",
    "",
  ].join("\n"));
  return config;
}
