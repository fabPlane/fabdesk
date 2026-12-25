import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, statSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { detectBinary, resolveFirst } from "../detect";
import { readCodexConfiguredModel, readCodexModelEfforts } from "../codex-model";
import { readCodexModelCatalog } from "../codex-models";
import { CodexStreamParser } from "../parsers/codex";
import { runAgentProcess } from "../process";
import type { AgentAdapter, AgentRun, AgentSession } from "../types";
import { MCP_SERVER_NAME, TOKEN_ENV } from "../types";
import { linkSharedAuth } from "./shared-auth";
import { runCodexAppServer } from "./codex-app-server";
import {
  agentEnv,
  isImage,
  promptWithAttachments,
  readFileIfExists,
  tomlString,
  writeFileEnsuringDir,
} from "./shared";

const CANDIDATES = ["codex", "~/.local/bin/codex"];
const standaloneCapabilities = new Map<string, { stamp: string; supported: boolean }>();
const mcpApprovalCapabilities = new Map<string, { stamp: string; supported: boolean }>();

function binaryStamp(bin: string, env: Record<string, string>): { path: string; stamp: string } | null {
  const path = Bun.which(bin, env.PATH ? { PATH: env.PATH } : {}) ?? bin;
  try {
    const info = statSync(path);
    return { path, stamp: `${info.mtimeMs}:${info.size}` };
  } catch {
    return null;
  }
}

function supportsStandalone(bin: string, env: Record<string, string>): boolean {
  const meta = binaryStamp(bin, env);
  if (!meta) return false;
  const cached = standaloneCapabilities.get(meta.path);
  if (cached?.stamp === meta.stamp) return cached.supported;
  const help = Bun.spawnSync([bin, "--help"], { env, windowsHide: true, stdout: "pipe", stderr: "ignore", timeout: 5_000 });
  const supported = help.exitCode === 0 && /(?:^|\s)--no-daemon(?:\s|$)/m.test(help.stdout.toString());
  if (help.exitCode === 0) standaloneCapabilities.set(meta.path, { stamp: meta.stamp, supported });
  return supported;
}

const MCP_APPROVAL_PROBE_SERVER = "__fabdesk_approval_probe__";
const MCP_APPROVAL_PROBE_CONFIG = [
  "-c",
  `mcp_servers.${MCP_APPROVAL_PROBE_SERVER}.url="http://127.0.0.1:1/mcp"`,
  "-c",
  `mcp_servers.${MCP_APPROVAL_PROBE_SERVER}.default_tools_approval_mode="approve"`,
];

/** Codex can omit untrusted project config from its inventory but load it later.
 * Keep those servers disabled too (#184). Even disabled entries need a transport
 * when the project layer is absent (#218). Match its kind without copying private
 * URLs, command lines or credentials into process arguments. */
function disabledMcpOverrides(cwd: string, foreignServers: string[]): string[] {
  const overrides = new Map(foreignServers.map(name => [name, "enabled=false"]));
  const raw = readFileIfExists(join(cwd, ".codex", "config.toml"));
  if (raw) {
    let servers: unknown;
    try {
      servers = (Bun.TOML.parse(raw) as { mcp_servers?: unknown }).mcp_servers;
    } catch {
      // Leave malformed project config diagnostics to Codex.
    }
    if (servers && typeof servers === "object" && !Array.isArray(servers)) {
      for (const [name, config] of Object.entries(servers)) {
        if (name === MCP_SERVER_NAME || overrides.has(name)) continue;
        const transport = typeof config?.url === "string"
          ? 'url="http://127.0.0.1:1/mcp"'
          : 'command="fabdesk-disabled"';
        overrides.set(name, `enabled=false,${transport}`);
      }
    }
  }
  return Array.from(overrides, ([name, value]) => `${tomlString(name)}={${value}}`);
}

function readCodexInventory(
  bin: string,
  cwd: string,
  env: Record<string, string>,
): { foreignServers: string[]; mcpApprovalMode: boolean } {
  const meta = binaryStamp(bin, env);
  const cached = meta ? mcpApprovalCapabilities.get(meta.path) : undefined;
  const knownApproval = cached && cached.stamp === meta?.stamp ? cached.supported : undefined;

  const spawnInventory = (extraArgs: string[] = []) =>
    Bun.spawnSync([bin, "mcp", "list", "--json", ...ISOLATION_CONFIG, ...extraArgs], {
      cwd,
      env,
      windowsHide: true,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });

  if (knownApproval !== undefined) {
    const inventory = spawnInventory();
    // Never fall back to an unisolated launch when the CLI cannot enumerate its config.
    if (inventory.exitCode !== 0) throw new Error("Codex MCP isolation: inventory command failed");
    return {
      foreignServers: codexForeignServers(inventory.stdout.toString()),
      mcpApprovalMode: knownApproval,
    };
  }

  // Piggyback the default_tools_approval_mode capability check onto the inventory call so modern
  // Codex CLIs pay zero extra subprocess spawns while older CLIs fall back cleanly to guardian.
  const probed = spawnInventory(MCP_APPROVAL_PROBE_CONFIG);
  if (probed.exitCode === 0) {
    const foreignServers = codexForeignServers(probed.stdout.toString()).filter(
      (name) => name !== MCP_APPROVAL_PROBE_SERVER,
    );
    if (meta) mcpApprovalCapabilities.set(meta.path, { stamp: meta.stamp, supported: true });
    return { foreignServers, mcpApprovalMode: true };
  }

  const fallback = spawnInventory();
  if (fallback.exitCode !== 0) throw new Error("Codex MCP isolation: inventory command failed");
  const foreignServers = codexForeignServers(fallback.stdout.toString());
  if (meta) mcpApprovalCapabilities.set(meta.path, { stamp: meta.stamp, supported: false });
  return { foreignServers, mcpApprovalMode: false };
}

export const CODEX_NONINTERACTIVE_INSTRUCTIONS =
  "Running non-interactively (no human is attached to answer questions). Do not call request_user_input; proceed using local files, bundled libraries, and documented engineering judgment, and report any unverified external data clearly in your final response.";

export const CODEX_QUESTION_INSTRUCTIONS =
  "You are running inside fabPlane. Prefer making sound engineering decisions from workspace files, bundled libraries, and standard PCB practice, documenting your assumptions and completing the design end-to-end. Only ask the user a question when a critical preference or locked-item decision genuinely cannot be inferred. When you do ask, use the fabdesk MCP tool request_user_input (mcp__fabdesk__request_user_input) rather than built-in request_user_input/request_user_input_async or a plain Markdown choice list, and wait for its reply.";

/**
 * `codex exec` (new thread) or `codex exec resume <thread_id>` (follow-up). The resume subcommand
 * has no `-C`/`--sandbox` flags, so the working directory comes from the spawn cwd and the sandbox
 * from a `-c sandbox_mode=…` override, which both forms accept.
 */
const ISOLATION_CONFIG = [
  "-c",
  "features.apps=false",
  "-c",
  "features.plugins=false",
  "-c",
  "features.remote_plugin=false",
];

/** Parse the CLI's effective inventory, including project config, without contacting servers. */
export function codexForeignServers(json: string): string[] {
  const entries: unknown = JSON.parse(json);
  if (!Array.isArray(entries)) throw new Error("Codex MCP isolation: invalid inventory");
  return entries
    .map((entry: unknown) => {
      if (
        typeof entry !== "object" ||
        entry === null ||
        !("name" in entry) ||
        typeof entry.name !== "string" ||
        !("transport" in entry)
      )
        throw new Error("Codex MCP isolation: invalid server entry");
      if (entry.name === MCP_SERVER_NAME) {
        const transport = entry.transport;
        if (
          typeof transport !== "object" ||
          transport === null ||
          !("type" in transport) ||
          transport.type !== "streamable_http"
        )
          throw new Error(
            "Codex MCP isolation: reserved fabdesk server must use HTTP. " +
              "FabDesk did not start Codex. Check the effective Codex settings for a conflicting " +
              "[mcp_servers.fabdesk] entry (for example in the project's .codex/config.toml " +
              "or the user CODEX_HOME/config.toml, normally ~/.codex/config.toml). " +
              "If it is an intentionally configured external server, give it a different, unused " +
              "server name and retry. Keep its settings intact; do not switch its transport just " +
              "to bypass this check.",
          );
      }
      return entry.name;
    })
    .filter((name) => name !== MCP_SERVER_NAME);
}

export function codexArgs(
  session: AgentSession,
  bin: string,
  foreignServers: string[] = [],
  standalone = false,
  mcpApprovalMode = true,
): string[] {
  const useGuardian =
    !session.planningOnly &&
    session.permission !== "bypass" &&
    (process.env["FABDESK_CODEX_GUARDIAN"] === "1" || !mcpApprovalMode);
  const nonInteractive = process.env["FABDESK_NONINTERACTIVE"] === "1";
  const args = [bin, ...(standalone ? ["--no-daemon"] : []), "exec"];
  // Legacy fallback: only enable Codex's second-model guardian review when explicitly opted in
  // (`FABDESK_CODEX_GUARDIAN=1`) or on older Codex CLIs lacking `default_tools_approval_mode`.
  if (useGuardian) args.push("--approve-for-me");
  if (session.resume) args.push("resume", session.resume);
  args.push("--json", "--skip-git-repo-check", ...ISOLATION_CONFIG);
  // `exec resume` also exposes Codex's own question tools, whose UI events this adapter cannot
  // answer. Route questions explicitly to our MCP bridge on every turn, including resumes, unless
  // running non-interactively.
  args.push(
    "-c",
    `developer_instructions=${tomlString(
      nonInteractive ? CODEX_NONINTERACTIVE_INSTRUCTIONS : CODEX_QUESTION_INSTRUCTIONS,
    )}`,
  );
  // A whole-table -c override merges with user config (0.160), so disable each
  // foreign entry explicitly. Keys must be inside the TOML value: Codex's dotted
  // override-path parser treats quote characters literally (0.160).
  const disabled = disabledMcpOverrides(session.cwd, foreignServers);
  if (disabled.length) args.push("-c", `mcp_servers={${disabled.join(",")}}`);
  if (session.planningOnly) {
    args.push("-c", 'sandbox_mode="read-only"', "-c", 'approval_policy="never"');
  } else if (session.permission === "bypass") {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else if (useGuardian) {
    // Fallback for legacy Codex CLIs or explicit FABDESK_CODEX_GUARDIAN=1 opt-in.
    args.push("-c", 'sandbox_mode="workspace-write"');
  } else {
    // Keep shell writes confined to workspace-write while pre-approving our own host-enforced
    // Fabdesk MCP server, avoiding rubber-stamp 2nd-model guardian reviews on every tool call.
    args.push(
      "-c",
      'sandbox_mode="workspace-write"',
      "-c",
      'approval_policy="never"',
      "-c",
      `mcp_servers.${MCP_SERVER_NAME}.default_tools_approval_mode="approve"`,
    );
  }
  if (!session.resume) args.push("-C", session.cwd);
  if (session.model) args.push("-m", session.model);
  if (session.effort) args.push("-c", `model_reasoning_effort=${tomlString(session.effort)}`);
  args.push(
    "-c",
    // Codex snapshots MCP tools at turn start and does not currently apply
    // tools/list_changed, so request the complete inventory up front.
    `mcp_servers.${MCP_SERVER_NAME}.url=${tomlString(withNativeProfile(session.mcp.url))}`,
    "-c",
    `mcp_servers.${MCP_SERVER_NAME}.enabled=true`,
    "-c",
    // Interactive questions wait up to 30 minutes; allow the server to return an unanswered
    // result before the CLI's tool deadline (normally only 60 seconds).
    `mcp_servers.${MCP_SERVER_NAME}.tool_timeout_sec=1830`,
    "-c",
    `mcp_servers.${MCP_SERVER_NAME}.bearer_token_env_var=${tomlString(TOKEN_ENV)}`,
  );
  if (session.planningOnly) args.push("-c", `mcp_servers.${MCP_SERVER_NAME}.enabled_tools=["request_project_creation","request_user_input"]`);
  for (const a of session.attachments) if (isImage(a)) args.push("-i", a.path);
  // Prompts commonly start with Markdown list markers (`- ...`). Without the option terminator,
  // Codex parses such prompts as CLI flags and exits with code 2 before emitting JSONL.
  args.push("--", promptWithAttachments(session.prompt, session.attachments, { skipImages: true }));
  return args;
}

function withNativeProfile(url: string): string {
  const endpoint = new URL(url);
  if (!endpoint.searchParams.has("profile")) {
    endpoint.searchParams.set("profile", "v2");
  }
  return endpoint.toString();
}

/**
 * Child-only config home: Codex exec can persist project trust even with -c overrides.
 * Never let that touch the user's config. Persist the overlay for follow-up thread IDs.
 * Exception: Windows EPERM uses the live home with a run warning, retaining credentials
 * safely while giving up per-project config isolation.
 */
export function codexEnv(
  session: AgentSession,
  onWarning?: (message: string) => void,
): Record<string, string> {
  const env = agentEnv(session);
  // A desktop-launched fabPlane can inherit its parent's chat bridge. A child agent must
  // connect to fabPlane's MCP server, not route UI tools back through that desktop chat.
  for (const name of ["CODEX_APP_TOOLS_PIPE_PATH", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "CODEX_TASK_WORKSPACE_VERIFYING_IDENTITY"]) delete env[name];
  const source = resolve(
    session.cwd,
    env["CODEX_HOME"] ?? join(env["HOME"] ?? env["USERPROFILE"] ?? homedir(), ".codex"),
  );
  const id = createHash("sha256").update(session.cwd).digest("hex");
  // A legacy private credential snapshot may contain a newer refresh token: never
  // bypass that rejection when changing the overlay layout.
  const legacyAuth = join(source, "fabdesk-agents", id, "auth.json");
  if (lstatSync(legacyAuth, { throwIfNoEntry: false })) linkSharedAuth(legacyAuth, join(source, "auth.json"));
  const isolated = join(source, "fabdesk-agents", "v2", id);
  mkdirSync(isolated, { recursive: true, mode: 0o700 });
  const raw = readFileIfExists(join(source, "config.toml"));
  const config = raw === undefined ? {} : (Bun.TOML.parse(raw) as Record<string, unknown>);
  const stripMcp = (table: Record<string, unknown>) => {
    for (const key of ["mcp_servers", "plugins", "marketplaces"]) delete table[key];
    for (const value of Object.values(table))
      if (typeof value === "object" && value !== null && !Array.isArray(value))
        stripMcp(value as Record<string, unknown>);
  };
  stripMcp(config);
  // Bun 1.4 runtime API, not yet declared by the pinned @types/bun 1.2.
  const toml = Bun.TOML as typeof Bun.TOML & { stringify(value: Record<string, unknown>): string };
  writeFileEnsuringDir(join(isolated, "config.toml"), toml.stringify(config), 0o600);
  try {
    linkSharedAuth(join(isolated, "auth.json"), join(source, "auth.json"));
    // Keep ordinary skills/instructions, while session history belongs to this project.
    // Sharing the global rollout tree makes fresh app-server startup backfill every user
    // conversation and can time out before initialize. Only an explicitly resumed rollout
    // is copied forward; credentials continue to use the single live auth symlink.
    for (const name of ["skills", "rules", "AGENTS.md"]) {
      const original = join(source, name);
      if (existsSync(original) && !existsSync(join(isolated, name)))
        symlinkSync(
          original,
          join(isolated, name),
          statSync(original).isDirectory()
            ? process.platform === "win32"
              ? "junction"
              : "dir"
            : "file",
        );
    }
  } catch (error) {
    // Windows file symlinks require a privilege ordinary accounts may not have.
    // Never substitute a credential copy or hard link: either can strand refreshes.
    // Snapshot/store validation errors still block launch on every platform.
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM")
      throw error;
    env["CODEX_HOME"] = source;
    onWarning?.(
      "Windows denied a Codex overlay symlink (EPERM). Using the original CODEX_HOME and live credential store; per-project config isolation is unavailable. Apps and plugins remain disabled and discovered foreign MCP servers are disabled, but full MCP isolation is not qualified. Codex may save config and state in the original home.",
    );
    return env;
  }
  for (const name of ["sessions", "archived_sessions"]) mkdirSync(join(isolated, name), { recursive: true });
  if (session.resume && /^[a-zA-Z0-9-]+$/.test(session.resume)) {
    for (const base of [source, join(source, "fabdesk-agents", id)]) for (const name of ["sessions", "archived_sessions"]) {
      const old = join(base, name); if (!existsSync(old)) continue;
      for (const file of new Bun.Glob(`**/*${session.resume}.jsonl`).scanSync({ cwd: old, onlyFiles: true })) {
        const destination = join(isolated, name, file);
        if (!existsSync(destination)) { mkdirSync(join(destination, ".."), { recursive: true }); copyFileSync(join(old, file), destination); }
      }
    }
  }
  env["CODEX_HOME"] = isolated;
  return env;
}

export const codexAdapter: AgentAdapter = {
  id: "codex",
  displayName: "Codex",
  installHint: process.platform === "win32"
    ? "Install Codex CLI: npm install -g @openai/codex, then run `codex login`. If already installed, set the path to `codex.exe` or `codex.cmd` under Settings → Agents → Binary path."
    : "Install Codex: npm install -g @openai/codex (or brew install codex), then run `codex login`.",
  detect: async (binaryPath) => {
    const detected = await detectBinary(CANDIDATES, binaryPath);
    const catalog = detected.installed && detected.path ? await readCodexModelCatalog(detected.path, detected.version) : undefined;
    const defaultModel = detected.installed ? readCodexConfiguredModel() ?? catalog?.defaultModel : undefined;
    return { ...detected, ...catalog, ...(defaultModel ? { defaultModel } : {}), ...(detected.installed ? { modelEfforts: readCodexModelEfforts() } : {}) };
  },
  models: () => [
    "gpt-5.5",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.3-codex-spark",
  ],
  /**
   * `codex exec --json` (0.150) has no approval channel: the exec subcommand has no
   * `--ask-for-approval`, and with `approval_policy="on-request"` it runs writes without emitting
   * any approval item. Supervising Codex needs client handling for
   * (`item/commandExecution/requestApproval`, `item/permissions/requestApproval`,
   * `item/tool/requestUserInput`). This branch supports questions, but native
   * permission decisions remain in the separate approvals integration.
   */
  supportsSupervised: false,
  run(session: AgentSession): AgentRun {
    const parser = new CodexStreamParser();
    const bin = resolveFirst(session.binaryPath ? [session.binaryPath] : CANDIDATES) ?? session.binaryPath ?? "codex";
    let isolationWarning: string | undefined;
    const env = codexEnv(session, (warning) => {
      isolationWarning = warning;
    });
    const { foreignServers, mcpApprovalMode } = readCodexInventory(bin, session.cwd, env);
    // New desktop CLIs otherwise reuse the app's shared server, which has its own tool
    // inventory and ignores this child process's per-run MCP setup. Older CLIs already run
    // standalone and do not recognize this flag, so detect support instead of version-guessing.
    const standalone = supportsStandalone(bin, env);
    const nonInteractive = process.env["FABDESK_NONINTERACTIVE"] === "1";
    const args = codexArgs(session, bin, foreignServers, standalone, mcpApprovalMode);
    const configArgs: string[] = [];
    for (let i = 0; i < args.length - 1; i++) if (args[i] === "-c") {
      const config = args[++i]!;
      // Native question instructions are supplied on thread/start, not exec's MCP-only prompt.
      if (!config.startsWith("developer_instructions=")) configArgs.push("-c", config);
    }
    const run = standalone && session.requestInput && !nonInteractive ? runCodexAppServer(session, [bin, "--no-daemon", "app-server", "--stdio", ...configArgs, "-c", "features.default_mode_request_user_input=true"], env, { mcpApprovalMode }) : runAgentProcess({
      cmd: args,
      cwd: session.cwd,
      env,
      parse: (line) => parser.feed(line),
      sessionId: () => parser.sessionId,
    });
    if (!isolationWarning) return run;
    const warning = isolationWarning;
    return {
      ...run,
      events: (async function* () {
        // A nonfatal warning belongs in the persisted run reply, not an error event
        // (the core treats an error event as a failed run even if the CLI succeeds).
        yield { type: "text" as const, delta: `⚠ ${warning}\n\n` };
        yield* run.events;
      })(),
    };
  },
};
