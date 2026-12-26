import { lstatSync } from "node:fs";
import { writeManagedConfig } from "./project-config";
import { join } from "node:path";
import { detectBinary, resolveFirst } from "../detect";
import { CursorStreamParser } from "../parsers/cursor";
import { runAgentProcess } from "../process";
import type { AgentAdapter, AgentRun, AgentSession } from "../types";
import { MCP_SERVER_NAME, TOKEN_ENV } from "../types";
import { agentEnv, promptWithAttachments } from "./shared";

const CANDIDATES = ["agent", "cursor-agent", "~/.local/bin/agent", "~/.local/bin/cursor-agent"];

export function cursorMcpPath(cwd: string): string {
  return join(cwd, ".cursor", "mcp.json");
}

export function writeCursorMcp(cwd: string, url: string): string {
  if (lstatSync(join(cwd, ".cursorrules"), { throwIfNoEntry: false }))
    throw new Error("Cannot automatically trust project settings in .cursorrules.");
  return writeManagedConfig(cursorMcpPath(cwd), url, endpoint => {
    const server = { url: endpoint, headers: { Authorization: `Bearer \${env:${TOKEN_ENV}}` } };
    return JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: server } }, null, 2) + "\n";
  });
}

export function cursorArgs(session: AgentSession, bin: string): string[] {
  const args = [
    bin,
    "-p",
    "--output-format",
    "stream-json",
    "--stream-partial-output",
    "--force",
    "--trust",
    "--approve-mcps",
    "--workspace",
    session.cwd,
  ];
  if (session.model) args.push("--model", session.model);
  // No resume in v1: the CLI's `--resume [chatId]` is documented but its stream-json ids are unverified.
  args.push(promptWithAttachments(session.prompt, session.attachments));
  return args;
}

/**
 * MCP isolation gap: this adapter can still load user and plugin servers.
 * No verified strict-MCP control is available for this CLI; a config-home override
 * alone does not establish an exclusive inventory. Do not claim Fabdesk-only MCP.
 */
export const cursorAdapter: AgentAdapter = {
  id: "cursor",
  displayName: "Cursor",
  beta: true,
  installHint:
    "Install the Cursor CLI: curl https://cursor.com/install -fsS | bash, then run `agent login`.",
  detect: (binaryPath) => detectBinary(CANDIDATES, binaryPath),
  models: () => ["auto", "sonnet-4.5", "opus-4.5", "gpt-5"],
  /** No approval channel in `cursor-agent` headless output. */
  supportsSupervised: false,
  run(session: AgentSession): AgentRun {
    const parser = new CursorStreamParser();
    writeCursorMcp(session.cwd, session.mcp.url);
    return runAgentProcess({
      cmd: cursorArgs(session, session.binaryPath ?? resolveFirst(CANDIDATES) ?? "agent"),
      cwd: session.cwd,
      env: agentEnv(session),
      parse: (line) => parser.feed(line),
      sessionId: () => parser.sessionId,
    });
  },
};
