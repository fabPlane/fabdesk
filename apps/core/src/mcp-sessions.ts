/**
 * Streamable-HTTP MCP sessions: one McpServer + transport per `mcp-session-id`.
 * All default agent sessions expose the flat 19-tool direct-engine v2 MCP surface (`createV2Registry`).
 * Desktop UI / MCP Apps callbacks (`fabdesk_ui_call`) dispatch against an isolated `uiRegistry`
 * without leaking UI tools into the agent's `tools/list`.
 */
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { z } from "zod/v4";
import {
  attachToRegistry,
  createUiToolRegistry,
  createV2Registry,
  FABDESK_SERVER_ICONS,
  filterRegistryForAccessMode,
  parseAccessMode,
  REVIEW_INSTRUCTIONS,
  ToolError,
  V2_INSTRUCTIONS,
  type AccessMode,
  type EngineApprovalDecision,
  type EngineInstallPlan,
  type ToolsetId,
  type ContextFactory,
  type McpAppsMode,
  type McpClientHint,
  type ProjectHandle,
  type ToolRegistry,
} from "@fabdesk/tools";
import { PERMISSION_PROMPT_TOOL } from "@fabdesk/agents";
import type { PermissionPromptResult } from "./agent-runs";
import { logger, errMsg } from "./log";
import { MCP_MAX_REQUEST_BYTES, MCP_MAX_TOOL_INPUT_ELEMENTS } from "./mcp-limits";

/** An explicit selection must never silently fall back to a different project. */
export async function resolveSessionProject(
  ref: string,
  resolve: (ref: string) => Promise<ProjectHandle | null>,
): Promise<ProjectHandle> {
  const project = await resolve(ref);
  if (!project) throw new ToolError(`Cannot resolve requested project "${ref}". Select a valid project or KiCad file.`, "not_found");
  if (isAbsolute(ref)) {
    const target = await realpath(ref).catch(() => null);
    const file = target && (await stat(target).catch(() => null))?.isFile();
    if (!target || (file ? dirname(target) : target) !== project.dir)
      throw new ToolError("Requested project resolved to a different directory.", "precondition");
    if (file) {
      const source = project.externalKicad;
      const files = source
        ? [source.boardPcb, source.boardSch, source.boardPro]
        : ["board.kicad_pcb", "board.kicad_sch", "board.kicad_pro"];
      if (!files.includes(basename(target)))
        throw new ToolError("Selected file does not belong to the resolved board.", "precondition");
    }
  }
  return project;
}

type Session = {
  id: string;
  server: McpServer;
  transport: WebStandardStreamableHTTPServerTransport;
  createdAt: number;
  lastSeen: number;
  token: string | null;
};

/** Toolsets excluded from agent MCP sessions unless explicitly opted in. */
export function defaultMcpExcludedToolsets(env: NodeJS.ProcessEnv = process.env): readonly ToolsetId[] {
  return env["FABDESK_MCP_ALLOW_APP_TOOLS"] === "1" ? [] : ["app"];
}

/**
 * Agents whose MCP config fabdesk writes with a raised per-call tool timeout (Codex `tool_timeout_sec=1830`, Claude
 * `timeout: 1_830_000`). Cursor's `.cursor/mcp.json` and Grok's `[mcp_servers.*]` have no known tool-timeout key, so
 * their runs keep the client default and durable calls there return a job id after the short wait.
 */
export const RAISED_TOOL_TIMEOUT_AGENTS: ReadonlySet<string> = new Set(["codex", "claude"]);

/** A client times a tool call out after ~60 s unless it was raised (the MCP SDK default and Codex's). */
export const DURABLE_WAIT_SHORT_MS = 50_000;
export const DURABLE_WAIT_MAX_MS = 25 * 60_000;
/** Clients whose tool calls outlast a durable job's wait (Claude Code resets its deadline on the progress heartbeat). */
const LONG_CALL_CLIENTS = /^claude-code$/i;

/**
 * How long a durable tool waits before it returns a job id (`runDurable`), per session client. undefined keeps the
 * default 25 min: fabdesk's own runs of an agent whose tool timeout it raised (RAISED_TOOL_TIMEOUT_AGENTS) and
 * clients known to wait. A declared timeout (`toolTimeoutSec`, from `fabdesk mcp --tool-timeout` or `/mcp?toolTimeoutSec=`)
 * waits just under it. Anything else, external Codex included, keeps its 60 s default as far as fabdesk can tell, so the
 * call returns a job id after 50 s and `job_control` continues it.
 */
export function durableWaitForClient(
  client: McpClientHint | undefined,
  opts: { ownRun?: boolean; toolTimeoutSec?: number } = {},
): number | undefined {
  const timeoutSec = client?.toolTimeoutSec ?? opts.toolTimeoutSec;
  if (timeoutSec && timeoutSec > 0) {
    const ms = timeoutSec * 1000;
    return Math.min(DURABLE_WAIT_MAX_MS, Math.max(1_000, ms - Math.min(10_000, ms / 4)));
  }
  if (opts.ownRun) return undefined;
  if (client?.name && LONG_CALL_CLIENTS.test(client.name)) return undefined;
  return DURABLE_WAIT_SHORT_MS;
}

export const KNOWN_MCP_DOMAINS = [
  "core",
  "cad",
  "cam",
  "sim",
  "comments",
  "connections",
  "shopping",
] as const;
export type McpDomainId = (typeof KNOWN_MCP_DOMAINS)[number];
const KNOWN_MCP_DOMAIN_SET: ReadonlySet<string> = new Set(KNOWN_MCP_DOMAINS);

/** Parse and validate optional MCP domain names; rejects unknown domains with a clear error. */
export function parseMcpDomains(raw: string | readonly string[] | undefined | null): McpDomainId[] {
  if (raw === undefined || raw === null) return [];
  const tokens = (Array.isArray(raw) ? raw : String(raw).split(","))
    .map((d) => String(d).trim().toLowerCase())
    .filter(Boolean);
  const invalid = tokens.filter((t) => !KNOWN_MCP_DOMAIN_SET.has(t));
  if (invalid.length > 0) {
    throw new ToolError(
      `Unknown MCP domain(s): ${invalid.join(", ")}. Valid domains: ${KNOWN_MCP_DOMAINS.join(", ")}.`,
      "invalid_args",
      { invalidDomains: invalid, validDomains: [...KNOWN_MCP_DOMAINS] },
    );
  }
  const seen = new Set<McpDomainId>();
  for (const t of tokens) seen.add(t as McpDomainId);
  return [...seen];
}

export type McpSessionOptions = {
  /** Isolated UI-only registry used by MCP Apps (`fabdesk_ui_call`); defaults to `createUiToolRegistry()`. */
  registry?: ToolRegistry;
  uiRegistry?: ToolRegistry;
  ctxFactory: ContextFactory;
  version: string;
  /** Hosts accepted in the `Host` header (DNS rebinding protection). Set after bind. */
  allowedHosts?: string[];
  idleMs?: number;
  hasProject?: (token: string | null) => boolean;
  /** Resolve an explicit `?project=` target so external KiCad folders enforce review mode on HTTP too. */
  resolveProject?: (ref: string) => Promise<ProjectHandle | null>;
  /**
   * The token belongs to a run fabdesk launched whose agent it raised the tool timeout for (RAISED_TOOL_TIMEOUT_AGENTS);
   * see `durableWaitForClient`.
   */
  ownRun?: (token: string | null) => boolean;
  userInput?: {
    enabledFor(token: string | null): boolean;
    handle(
      token: string | null,
      req: { question: string; options?: string[] },
      signal: AbortSignal,
    ): Promise<{ status: "answered" | "unanswered"; answer: string | null }>;
  };
  /**
   * Serves the `permission_prompt` tool Claude Code's `--permission-prompt-tool` calls in
   * supervised mode. Blocks until the daemon has a decision; absent, the tool is not registered.
   */
  permissionPrompt?: {
    /** Only sessions opened with a supervised run's token see the tool; the model must not find it in full mode. */
    enabledFor(token: string | null): boolean;
    handle(
      token: string | null,
      req: { toolName: string; input: unknown; toolUseId?: string },
    ): Promise<PermissionPromptResult>;
  };
  /** Optional native Fabdesk Desktop approval fallback for engine installations when the client lacks form elicitation. */
  engineApproval?: {
    handle(
      token: string | null,
      plan: EngineInstallPlan,
      signal: AbortSignal,
    ): Promise<EngineApprovalDecision>;
  };
};

/** Claude Code sends `{ tool_name, input, tool_use_id }`; the schema is what makes it "an MCP tool" to the CLI. */
const PERMISSION_PROMPT_INPUT = {
  tool_name: z.string(),
  input: z.unknown(),
  tool_use_id: z.string().optional(),
};

export type ResolvedMcpSessionSurface = {
  useV2: boolean;
  accessMode: AccessMode;
  domains: McpDomainId[];
  nonInteractive: boolean;
  canAsk: boolean;
  registry: ToolRegistry;
  instructions: string;
  attachOptions: Pick<
    NonNullable<Parameters<typeof attachToRegistry>[3]>,
    "apps" | "domains" | "excludeToolsets" | "initialToolsets" | "initialTools" | "toolsOnly" | "uiRegistry"
  >;
};

export { REVIEW_INSTRUCTIONS };

/**
 * Shared MCP surface selection for both the HTTP daemon (`McpSessionManager`) and `--standalone`
 * stdio (`mcp-stdio.ts`): flat 19-tool direct-engine v2 agent registry by default, optional
 * domain packs (`?domains=cad,sim`), specialized `planning`/`substrate` profiles, headless guard,
 * and isolated UI-only registry for MCP Apps.
 */
export async function resolveMcpSessionSurface(opts: {
  baseRegistry?: ToolRegistry | (() => ToolRegistry);
  uiRegistry?: ToolRegistry | (() => ToolRegistry);
  query?: URLSearchParams;
  env?: NodeJS.ProcessEnv;
  domains?: readonly string[];
  inProject?: boolean;
  canAsk?: boolean;
  defaultApps?: McpAppsMode;
  mode?: AccessMode;
} = {}): Promise<ResolvedMcpSessionSurface> {
  const env = opts.env ?? process.env;
  const query = new URLSearchParams(opts.query ?? undefined);
  const daemonMode = parseAccessMode(env["FABDESK_MCP_MODE"], "edit");
  const requestedMode = opts.mode ?? parseAccessMode(query.get("mode"), daemonMode);
  // Daemon policy can further restrict permissions; a caller can never widen review to edit.
  const accessMode: AccessMode = daemonMode === "review" || requestedMode === "review" ? "review" : "edit";
  const nonInteractive = env["FABDESK_NONINTERACTIVE"] === "1";
  const canAsk = !nonInteractive && opts.canAsk === true;
  const profile = query.get("profile");
  const isPlanning = profile === "planning";
  const isSubstrate = profile === "substrate";
  const useV2 = !isPlanning && !isSubstrate;

  const parsedDomains =
    opts.domains !== undefined
      ? parseMcpDomains(opts.domains)
      : query.has("domains")
        ? parseMcpDomains(query.get("domains"))
        : parseMcpDomains(env["FABDESK_MCP_V2_DOMAINS"]);
  const domains = new Set<McpDomainId>(parsedDomains);
  const effectiveDomains: McpDomainId[] = ["core", ...parsedDomains.filter((d) => d !== "core")];
  const includeApp = useV2 && accessMode === "edit" && env["FABDESK_MCP_ALLOW_APP_TOOLS"] === "1";

  const rawRegistry = createV2Registry({
    compact: useV2,
    workspace: accessMode === "edit" && (isPlanning || !(opts.inProject || query.get("project"))),
    includeCad: useV2 && accessMode === "edit" && domains.has("cad"),
    includeCam: useV2 && accessMode === "edit" && domains.has("cam"),
    includeSim: useV2 && domains.has("sim"),
    includeComments: useV2 && domains.has("comments"),
    includeConnections: useV2 && domains.has("connections"),
    includeShopping: useV2 && domains.has("shopping"),
    includeApp,
  });
  const registry = filterRegistryForAccessMode(rawRegistry, accessMode);

  const resolvedUiRegistry = (() => {
    const src = opts.uiRegistry ?? opts.baseRegistry;
    const ui = !src ? createUiToolRegistry() : typeof src === "function" ? src() : src;
    return filterRegistryForAccessMode(ui, accessMode);
  })();

  const instructions =
    accessMode === "review"
      ? REVIEW_INSTRUCTIONS
      : useV2
        ? V2_INSTRUCTIONS + (canAsk ? USER_INPUT_INSTRUCTIONS : "")
        : INSTRUCTIONS + (canAsk ? USER_INPUT_INSTRUCTIONS : "");

  const initialToolsets: ToolsetId[] = includeApp ? ["core", "app"] : ["core"];
  const initialTools = isPlanning && accessMode === "edit"
    ? ["request_project_creation"]
    : isSubstrate
      ? []
      : registry.list().map((t) => t.name);

  const appsParam = query.get("apps");
  const apps: McpAppsMode =
    isPlanning || isSubstrate
      ? "off"
      : appsParam === "on" || appsParam === "off"
        ? appsParam
        : profile === "v2"
          ? "off"
          : (opts.defaultApps ?? "auto");

  const excludeToolsets = defaultMcpExcludedToolsets(env);

  return {
    useV2,
    accessMode,
    domains: effectiveDomains,
    nonInteractive,
    canAsk,
    registry,
    instructions,
    attachOptions: {
      apps,
      domains: effectiveDomains,
      uiRegistry: resolvedUiRegistry,
      ...(excludeToolsets.length ? { excludeToolsets } : {}),
      initialToolsets,
      initialTools,
      ...(isPlanning || isSubstrate ? { toolsOnly: true } : {}),
    },
  };
}

export class McpSessionManager {
  private readonly sessions = new Map<string, Session>();
  private sweeper: ReturnType<typeof setInterval> | null = null;
  allowedHosts: string[];

  constructor(private readonly opts: McpSessionOptions) {
    this.allowedHosts = opts.allowedHosts ?? [];
    const idle = opts.idleMs ?? 60 * 60_000;
    this.sweeper = setInterval(() => {
      const cutoff = Date.now() - idle;
      for (const s of this.sessions.values()) if (s.lastSeen < cutoff) void this.close(s.id);
    }, 60_000);
    if (typeof this.sweeper === "object" && "unref" in this.sweeper) this.sweeper.unref();
  }

  /** Sessions total, or only those with traffic in the last `withinMs`. */
  activeCount(opts: { withinMs?: number } = {}): number {
    if (opts.withinMs === undefined) return this.sessions.size;
    const cutoff = Date.now() - opts.withinMs;
    let n = 0;
    for (const s of this.sessions.values()) if (s.lastSeen >= cutoff) n++;
    return n;
  }

  list(): Array<{ id: string; createdAt: string; lastSeen: string }> {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      createdAt: new Date(s.createdAt).toISOString(),
      lastSeen: new Date(s.lastSeen).toISOString(),
    }));
  }

  async handle(req: Request, opts: { token?: string | null } = {}): Promise<Response> {
    const sessionId = req.headers.get("mcp-session-id");
    if (sessionId) {
      const s = this.sessions.get(sessionId);
      if (!s)
        return json(404, {
          jsonrpc: "2.0",
          error: { code: -32001, message: "Session not found" },
          id: null,
        });
      s.lastSeen = Date.now();
      return s.transport.handleRequest(
        req,
        opts.token ? { authInfo: { token: opts.token, clientId: "fabdesk", scopes: [] } } : {},
      );
    }
    if (req.method !== "POST")
      return json(400, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Bad Request: Mcp-Session-Id header required" },
        id: null,
      });
    // New session: the transport validates that the body is an initialize request.
    const userInput = this.opts.userInput;
    const query = new URL(req.url).searchParams;
    const explicitProjectRef = query.get("project");
    let resolvedProject: ProjectHandle | null = null;
    let forcedMode: AccessMode | undefined;
    let surface: ResolvedMcpSessionSurface;
    try {
      if (explicitProjectRef && this.opts.resolveProject) {
        resolvedProject = await resolveSessionProject(explicitProjectRef, this.opts.resolveProject);
        if (resolvedProject.externalKicad) forcedMode = "review";
      }
      surface = await resolveMcpSessionSurface({
        ...(this.opts.uiRegistry ?? this.opts.registry
          ? { uiRegistry: this.opts.uiRegistry ?? this.opts.registry }
          : {}),
        query,
        ...(forcedMode ? { mode: forcedMode } : {}),
        inProject: this.opts.hasProject?.(opts.token ?? null) === true,
        canAsk: userInput?.enabledFor(opts.token ?? null) === true,
      });
    } catch (error) {
      if (error instanceof ToolError) {
        return json(400, {
          jsonrpc: "2.0",
          error: { code: -32602, message: error.message, ...(error.data ? { data: error.data } : {}) },
          id: null,
        });
      }
      throw error;
    }
    const server = new McpServer(
      {
        name: "fabdesk",
        title: "fabPlane",
        version: this.opts.version,
        icons: FABDESK_SERVER_ICONS,
      },
      {
        instructions: surface.instructions,
        maxToolInputElements: MCP_MAX_TOOL_INPUT_ELEMENTS,
      },
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      maxRequestBodySize: MCP_MAX_REQUEST_BYTES,
      sessionIdGenerator: () => crypto.randomUUID(),
      enableDnsRebindingProtection: this.allowedHosts.length > 0,
      ...(this.allowedHosts.length > 0 ? { allowedHosts: this.allowedHosts } : {}),
      onsessioninitialized: (id) => {
        this.sessions.set(id, {
          id,
          server,
          transport,
          createdAt: Date.now(),
          lastSeen: Date.now(),
          token: opts.token ?? null,
        });
        logger.info("mcp session opened", { id });
      },
      onsessionclosed: (id) => {
        this.sessions.delete(id);
        logger.info("mcp session closed", { id });
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) this.sessions.delete(transport.sessionId);
    };
    const ownRun = this.opts.ownRun?.(opts.token ?? null) === true;
    const declaredTimeout = Number(query.get("toolTimeoutSec"));
    const boundProjectRef = resolvedProject ? (explicitProjectRef ?? undefined) : undefined;
    const boundProjectDir = resolvedProject?.dir;
    const callerCwd = query.get("cwd")?.trim() || undefined;
    const sessionCtxFactory: ContextFactory = (req) =>
      this.opts.ctxFactory({
        ...req,
        projectRef: req.projectRef ?? boundProjectRef,
        ...(boundProjectDir ? { boundProjectDir } : {}),
        ...(callerCwd ? { cwd: callerCwd } : {}),
        accessMode: surface.accessMode,
      });
    const sessionTokenForApproval = opts.token ?? null;
    attachToRegistry(server, surface.registry, sessionCtxFactory, {
      ...surface.attachOptions,
      ...(this.opts.engineApproval
        ? {
            fallbackEngineApproval: (plan, signal) =>
              this.opts.engineApproval!.handle(sessionTokenForApproval, plan, signal),
          }
        : {}),
      durableWaitMs: (client) =>
        durableWaitForClient(client, {
          ownRun,
          ...(declaredTimeout > 0 ? { toolTimeoutSec: declaredTimeout } : {}),
        }),
    });
    const prompt = this.opts.permissionPrompt;
    if (userInput && surface.canAsk) {
      const sessionToken = opts.token ?? null;
      server.registerTool(
        "request_user_input",
        {
          title: "Ask a question",
          description:
            "Ask the user a question in the chat with clickable choices and a custom-answer field. Waits for their submitted answer. Use this instead of asking questions as plain text or guessing the user's choice. Ask one question at a time. If unanswered, stop dependent work and ask the user to resume; never treat it as consent or select a default.",
          inputSchema: {
            question: z.string().trim().min(1).max(2000),
            options: z.array(z.string().trim().min(1).max(500)).max(8).optional(),
          } as unknown as ZodRawShapeCompat,
          annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            openWorldHint: false,
            idempotentHint: false,
          },
        },
        async (args: Record<string, unknown>, extra) => {
          if (
            !sessionToken ||
            extra.authInfo?.token !== sessionToken ||
            !userInput.enabledFor(sessionToken)
          )
            return {
              isError: true,
              content: [
                {
                  type: "text" as const,
                  text: "This question requires the original active chat run. Do not assume an answer.",
                },
              ],
            };
          const progressToken = extra._meta?.progressToken;
          let progress = 0;
          const heartbeat =
            progressToken === undefined
              ? null
              : setInterval(() => {
                  void extra
                    .sendNotification({
                      method: "notifications/progress",
                      params: {
                        progressToken,
                        progress: ++progress,
                        message: "Waiting for the user's answer",
                      },
                    })
                    .catch(() => {});
                }, 15_000);
          try {
            const result = await userInput.handle(
              sessionToken,
              {
                question: String(args["question"]),
                ...(Array.isArray(args["options"]) ? { options: args["options"] as string[] } : {}),
              },
              extra.signal,
            );
            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify({
                    ...result,
                    ...(result.status === "unanswered"
                      ? {
                          instruction:
                            "No answer was received. Stop work that depends on this choice. Do not guess or treat this as consent.",
                        }
                      : {}),
                  }),
                },
              ],
            };
          } finally {
            if (heartbeat !== null) clearInterval(heartbeat);
          }
        },
      );
    }
    if (prompt && prompt.enabledFor(opts.token ?? null))
      this.registerPermissionPrompt(server, (token, req) => prompt.handle(token, req));
    await server.connect(transport);
    return transport.handleRequest(
      req,
      opts.token ? { authInfo: { token: opts.token, clientId: "fabdesk", scopes: [] } } : {},
    );
  }

  /**
   * The reply has to be exactly one text block whose text is the JSON permission result; anything
   * else the CLI treats as a deny. The run token in the call's bearer is what ties the prompt to a
   * run, so the tool is registered per session but stateless.
   */
  private registerPermissionPrompt(
    server: McpServer,
    handler: NonNullable<McpSessionOptions["permissionPrompt"]>["handle"],
  ): void {
    server.registerTool(
      PERMISSION_PROMPT_TOOL,
      {
        title: "Permission prompt",
        description:
          "Internal: Claude Code asks the fabdesk daemon whether a tool call may run in supervised mode. Not for the model to call.",
        inputSchema: PERMISSION_PROMPT_INPUT as unknown as ZodRawShapeCompat,
        annotations: {
          title: "Permission prompt",
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: false,
          idempotentHint: false,
        },
      },
      async (args: Record<string, unknown>, extra) => {
        let result: PermissionPromptResult;
        try {
          result = await handler(extra.authInfo?.token ?? null, {
            toolName: String(args["tool_name"] ?? ""),
            input: args["input"],
            ...(typeof args["tool_use_id"] === "string" ? { toolUseId: args["tool_use_id"] } : {}),
          });
        } catch (e) {
          logger.warn("permission prompt failed", { error: errMsg(e) });
          result = { behavior: "deny", message: `permission prompt failed: ${errMsg(e)}` };
        }
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      },
    );
  }

  async close(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    await s.transport
      .close()
      .catch((e) => logger.warn("mcp transport close failed", { error: errMsg(e) }));
    await s.server.close().catch(() => {});
  }

  async closeAll(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export const INSTRUCTIONS =
  "Project-scoped tools use the selected project unless `project` is supplied.";

export const USER_INPUT_INSTRUCTIONS =
  " When you need the user's preference or clarification, use request_user_input to display an interactive question, rather than asking in prose. Supply concise options when useful; the UI always allows a custom answer. Wait for the submitted answer before doing work that depends on it. An unanswered or cancelled question is not permission to choose for the user.";
