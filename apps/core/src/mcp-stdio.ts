/**
 * `fabdesk-core mcp`: stdio MCP server. Proxies to a live daemon (from daemon.json) so the GUI sees
 * the activity; otherwise `--standalone` runs the registry in-process.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { DaemonHandshake, MCP_SESSION_CONTRACT, Health } from "@fabdesk/protocol";
import {
  attachToRegistry,
  isToolAllowedInMode,
  clientSupportsApps,
  createUiToolRegistry,
  FABDESK_SERVER_ICONS,
  MCP_CLIENT_META,
  parseAccessMode,
  ToolError,
  type AccessMode,
  type McpClientHint,
} from "@fabdesk/tools";
import { locateAppBridgeFile } from "./app-bridge";
import { TokenSet } from "./auth";
import { createAuth } from "./auth-facade";
import { createCloudService, storedCredentialToken } from "./cloud";
import { EventBus } from "./bus";
import { resolveConfig } from "./config";
import { createContextFactory } from "./context";
import { Store } from "./db";
import { logger, errMsg } from "./log";
import {
  DURABLE_WAIT_MAX_MS,
  durableWaitForClient,
  INSTRUCTIONS,
  parseMcpDomains,
  resolveMcpSessionSurface,
  resolveSessionProject,
  type McpDomainId,
} from "./mcp-sessions";
import { MCP_MAX_TOOL_INPUT_ELEMENTS } from "./mcp-limits";
import { registerStandaloneSetup } from "./standalone-setup";
import { ProjectStore } from "./projects";
import { pidAlive } from "./serve";
export type McpStdioOptions = {
  standalone?: boolean;
  approveImportCopy?: string;
  project?: string;
  dataDir?: string;
  handshakeFile?: string;
  /** Access mode: `edit` (default) or `review` (strict read-only). */
  mode?: AccessMode;
  /** Optional MCP domains (e.g. `cad`, `sim`, `shopping`, `comments`, `connections`). */
  domains?: string[];
  /** Always list the MCP Apps views (Codex / ChatGPT plugin). Default: only for clients that advertise MCP Apps. */
  apps?: boolean;
  /**
   * The host's per-call tool timeout in seconds, when it was raised (Codex `tool_timeout_sec`). Board jobs then wait just
   * under it before returning a job id; unknown, they wait 50 s for hosts other than Claude Code (`durableWaitForClient`).
   */
  toolTimeoutSec?: number;
};

export type DaemonProbeResult =
  | { status: "ready"; handshake: DaemonHandshake }
  | { status: "absent" }
  | { status: "stale"; reason: string }
  | { status: "incompatible"; reason: string; handshake: DaemonHandshake };

export async function readHandshake(path: string): Promise<DaemonHandshake | null> {
  try {
    const parsed = DaemonHandshake.safeParse(JSON.parse(await Bun.file(path).text()));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function probeLiveDaemon(path: string, requireMcp = true): Promise<DaemonProbeResult> {
  if (!existsSync(path)) return { status: "absent" };
  const hs = await readHandshake(path);
  if (!hs) return { status: "stale", reason: "unreadable or invalid handshake file" };
  if (!["127.0.0.1", "localhost", "[::1]"].includes(hs.host))
    return { status: "incompatible", reason: "expected loopback daemon", handshake: hs };
  if (!pidAlive(hs.pid)) return { status: "stale", reason: `daemon pid ${hs.pid} is not running` };

  let healthRes: Response;
  try {
    healthRes = await fetch(`http://${hs.host}:${hs.port}/health`, {
      redirect: "error",
      signal: AbortSignal.timeout(1500),
    });
  } catch (error) {
    const msg = errMsg(error);
    if (/ECONNREFUSED|ConnectionRefused|Unable to connect/i.test(msg)) {
      return { status: "stale", reason: `daemon unreachable: ${msg}` };
    }
    return {
      status: "incompatible",
      reason: `daemon health probe failed while pid ${hs.pid} is alive: ${msg}`,
      handshake: hs,
    };
  }

  if (!healthRes.ok) {
    return {
      status: "incompatible",
      reason: `daemon health returned HTTP ${healthRes.status}`,
      handshake: hs,
    };
  }

  let health: unknown;
  try {
    const parsed = await healthRes.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        status: "incompatible",
        reason: "daemon health returned non-object JSON",
        handshake: hs,
      };
    }
    health = parsed;
  } catch (error) {
    return {
      status: "incompatible",
      reason: `daemon health returned malformed JSON: ${errMsg(error)}`,
      handshake: hs,
    };
  }

  const identity = Health.pick({
    ok: true, pid: true, version: true, channel: true, runtimeId: true, mcpContract: true,
  }).safeParse(health);
  if (!identity.success || identity.data.pid !== hs.pid ||
      identity.data.runtimeId !== hs.runtimeId || identity.data.channel !== hs.channel ||
      identity.data.version !== hs.version) {
    return { status: "incompatible", reason: "daemon identity does not match its handshake", handshake: hs };
  }
  if (requireMcp && identity.data.mcpContract !== MCP_SESSION_CONTRACT) {
    return { status: "incompatible", reason: `expected MCP contract ${MCP_SESSION_CONTRACT}`, handshake: hs };
  }

  // Health succeeded, confirming the daemon is reachable: any auth error or timeout is incompatible, never stale.
  try {
    const auth = await fetch(`http://${hs.host}:${hs.port}/settings`, {
      headers: { authorization: `Bearer ${hs.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(1500),
    });
    if (auth.status !== 200) {
      return {
        status: "incompatible",
        reason: `daemon token rejected with HTTP ${auth.status}`,
        handshake: hs,
      };
    }
  } catch (error) {
    return {
      status: "incompatible",
      reason: `daemon auth check failed after health succeeded: ${errMsg(error)}`,
      handshake: hs,
    };
  }

  return { status: "ready", handshake: hs };
}

export async function findLiveDaemon(path: string): Promise<DaemonHandshake | null> {
  const probe = await probeLiveDaemon(path, false);
  return probe.status === "ready" ? probe.handshake : null;
}

/** A project directory given explicitly, or the cwd when it holds fabdesk.json. */
function detectProjectDir(explicit?: string): string | null {
  if (explicit) return resolve(explicit);
  const cwd = process.cwd();
  return existsSync(join(cwd, "fabdesk.json")) ? cwd : null;
}

export async function runMcpStdio(opts: McpStdioOptions = {}): Promise<void> {
  const config = resolveConfig({ ...(opts.dataDir ? { dataDir: opts.dataDir } : {}) });
  const projectDir = detectProjectDir(opts.project);
  // Most-restrictive-wins precedence: a review environment restriction cannot be widened by --mode edit.
  const envMode = parseAccessMode(process.env["FABDESK_MCP_MODE"], "edit");
  const explicitMode = opts.mode ?? envMode;
  const requestedMode: AccessMode = envMode === "review" || explicitMode === "review" ? "review" : "edit";
  const requestedDomains: McpDomainId[] =
    opts.domains !== undefined
      ? parseMcpDomains(opts.domains)
      : parseMcpDomains(process.env["FABDESK_MCP_V2_DOMAINS"]);
  if (!opts.standalone) {
    // Packaged Electron writes its handshake under productName, while the
    // core's credentials and standalone daemon live under fabdesk.
    const isolated = opts.handshakeFile || opts.dataDir || process.env["FABDESK_HOME"]?.trim();
    const desktop = join(config.home, "..", "fabPlane", "daemon.json");
    let probe = await probeLiveDaemon(opts.handshakeFile ?? (isolated ? config.handshakePath : desktop));
    if (!isolated && (probe.status === "absent" || probe.status === "stale")) {
      probe = await probeLiveDaemon(config.handshakePath);
    }
    if (probe.status === "ready") {
      // Only setup can create a new writer outside Desktop. Probe first so
      // incompatible or unauthorized daemons still fail closed. Revalidate
      // after opening the project store before exposing any local tools.
      if (opts.mode === "edit" && requestedMode === "edit" && opts.project && projectDir) {
        const file = /\.kicad_(pro|sch|pcb)$/i.test(projectDir) &&
          (await stat(projectDir).catch(() => null))?.isFile();
        const directory = file ? dirname(projectDir) : projectDir;
        const entries = await readdir(directory).catch(() => null);
        const stems = file ? [basename(projectDir, extname(projectDir))]
          : entries?.filter(name => name.endsWith(".kicad_pro")).map(name => basename(name, ".kicad_pro"));
        const complete = stems?.some(stem => ["pro", "sch", "pcb"].every(ext =>
          entries?.includes(stem + ".kicad_" + ext)));
        if (entries && ((!file && entries.length === 0) || (!entries.includes("fabdesk.json") && complete))) {
          return standalone(opts, projectDir, requestedMode, requestedDomains, true);
        }
      }
      logger.info("proxying stdio MCP to the running daemon", {
        port: probe.handshake.port,
        pid: probe.handshake.pid,
        mode: requestedMode,
        domains: requestedDomains,
      });
      await proxyToDaemon(
        probe.handshake,
        projectDir,
        opts.apps === true,
        opts.toolTimeoutSec,
        requestedMode,
        requestedDomains,
      );
      return;
    }
    if (probe.status === "incompatible") {
      throw new ToolError(
        `Reachable fabdesk daemon (pid ${probe.handshake.pid}, port ${probe.handshake.port}) is incompatible (${probe.reason}). Refusing to start a second writer; restart or update Desktop or @fabplane/mcp and reconnect.`,
        "precondition",
        { reason: probe.reason, pid: probe.handshake.pid, port: probe.handshake.port },
      );
    }
    if (probe.status === "stale") {
      logger.info("ignoring stale daemon handshake; running standalone MCP server", {
        reason: probe.reason,
      });
    } else {
      logger.info("no live daemon; running standalone MCP server");
    }
  }
  await standalone(opts, projectDir, requestedMode, requestedDomains);
}

/** Relay server→client reverse requests (e.g. `elicitation/create`, `roots/list`) from upstream daemon to downstream host. */
export function forwardReverseRequests(upstreamClient: Client, downstreamServer: () => Server | null): void {
  const Any = z.looseObject({});
  upstreamClient.fallbackRequestHandler = async (request, extra) => {
    const target = downstreamServer();
    if (!target) {
      throw new ToolError("Downstream stdio server is not ready to handle reverse requests.", "unavailable");
    }
    return await target.request(
      { method: request.method, ...(request.params !== undefined ? { params: request.params } : {}) } as never,
      Any as never,
      { signal: extra.signal },
    );
  };
}

/** Generic JSON-RPC proxy: every request/notification is forwarded verbatim in both directions. */
async function proxyToDaemon(
  hs: DaemonHandshake,
  projectDir: string | null,
  apps: boolean,
  toolTimeoutSec?: number,
  mode?: AccessMode,
  domains: readonly McpDomainId[] = [],
): Promise<void> {
  type Upstream = { client: Client; transport: StreamableHTTPClientTransport };
  let server: Server | null = null;
  const open = async (
    withApps: boolean,
    hostCaps: Record<string, unknown> = {},
    hostInfo?: { name: string; version: string },
  ): Promise<Upstream> => {
    const client = new Client(
      hostInfo ?? { name: "fabdesk-core-stdio", version: hs.version },
      { capabilities: hostCaps as never },
    );
    forwardReverseRequests(client, () => server);
    const url = new URL(`http://${hs.host}:${hs.port}/mcp`);
    if (withApps) url.searchParams.set("apps", "on");
    if (mode) url.searchParams.set("mode", mode);
    if (domains.length) url.searchParams.set("domains", domains.join(","));
    if (toolTimeoutSec && toolTimeoutSec > 0) url.searchParams.set("toolTimeoutSec", String(toolTimeoutSec));
    // The daemon starts the session as a desktop run on this project would (the board toolset for a placed board).
    if (projectDir) url.searchParams.set("project", projectDir);
    // Forward the originating client's working directory for main/worktree conflict detection.
    url.searchParams.set("cwd", process.cwd());
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${hs.token}` } },
    });
    try {
      await client.connect(transport as unknown as Transport);
      if (client.getServerVersion()?.version !== hs.version)
        throw new ToolError("MCP server version changed during attachment.", "precondition");
    } catch (error) {
      if (transport.sessionId) await transport.terminateSession().catch(() => {});
      await client.close().catch(() => {});
      throw error;
    }
    client.fallbackNotificationHandler = async (n) => {
      await server
        ?.notification({ method: n.method, ...(n.params ? { params: n.params } : {}) } as never)
        .catch(() => {});
    };
    client.onclose = () => {
      logger.info("daemon connection closed; exiting");
      // Give any in-flight forwardRequests error reply a brief window to flush over stdio before closing.
      setTimeout(() => {
        void (server?.close() ?? Promise.resolve()).finally(() => process.exit(0));
      }, 150).unref?.();
    };
    return { client, transport };
  };
  let upstream = await open(apps);
  // Once the downstream host completes initialize, reopen upstream with the host's real capabilities
  // (elicitation, roots, MCP Apps) and clientInfo so reverse requests and capability checks work identically
  // over the daemon-proxied path as over direct stdio.
  let ready: Promise<void> = Promise.resolve();
  const remoteCaps = upstream.client.getServerCapabilities() ?? {};
  server = new Server(
    { name: "fabdesk", title: "fabPlane", version: hs.version, icons: FABDESK_SERVER_ICONS },
    { capabilities: remoteCaps, instructions: upstream.client.getInstructions() ?? INSTRUCTIONS },
  );
  const downstream = server;
  downstream.oninitialized = () => {
    const hostCaps = (downstream.getClientCapabilities() ?? {}) as Record<string, unknown>;
    const hostInfo = downstream.getClientVersion();
    const needsApps = !apps && clientSupportsApps(downstream.getClientCapabilities());
    const hasHostIdentity = Object.keys(hostCaps).length > 0 || Boolean(hostInfo?.name);
    if (!needsApps && !hasHostIdentity) return;
    ready = (async () => {
      const previous = upstream;
      upstream = await open(apps || needsApps, hostCaps, hostInfo);
      previous.client.onclose = () => {};
      await previous.transport.terminateSession().catch(() => {});
      await previous.client.close().catch(() => {});
    })().catch((e) =>
      logger.warn("failed to reopen daemon session with host capabilities; keeping initial session", {
        error: errMsg(e),
      }),
    );
  };
  forwardRequests(downstream, async () => {
    await ready;
    return upstream.client;
  }, {
    projectDir,
    sessionId: () => upstream.transport.sessionId,
    ...(toolTimeoutSec ? { toolTimeoutSec } : {}),
  });
  downstream.fallbackNotificationHandler = async (n) => {
    await ready;
    await upstream.client
      .notification({ method: n.method, ...(n.params ? { params: n.params } : {}) } as never)
      .catch(() => {});
  };
  try {
    await serveStdio(downstream);
  } finally {
    await ready;
    upstream.client.onclose = () => {};
    await upstream.transport.terminateSession().catch(() => {});
    await upstream.client.close().catch(() => {});
  }
}

/** The SDK does not signal transport closure on stdin EOF. Listen before connecting. */
async function serveStdio(server: Server | McpServer): Promise<void> {
  const transport = new StdioServerTransport();
  const { promise, resolve } = Promise.withResolvers<void>();
  const done = () => resolve();
  process.stdin.once("end", done);
  process.stdin.once("close", done);
  process.once("SIGINT", done);
  process.once("SIGTERM", done);
  transport.onclose = done;
  try {
    await server.connect(transport);
    if (!process.stdin.readableEnded && !process.stdin.destroyed) await promise;
  } finally {
    process.stdin.off("end", done);
    process.stdin.off("close", done);
    process.off("SIGINT", done);
    process.off("SIGTERM", done);
    await server.close().catch(() => {});
  }
}

/** Margin over the daemon's durable wait for the reply (the job id or result) to reach the proxy. */
const PROXY_REPLY_MARGIN_MS = 2 * 60_000;

/**
 * How long the proxy waits for the daemon's reply to one request, between progress notifications (each one resets it).
 * A tools/call waits as long as the daemon's durable wait for this host (`durableWaitForClient`, the same hint the daemon
 * gets; 25 min for Claude Code) plus a margin, and at least the host's declared timeout; anything else keeps the SDK's 60 s.
 * The SDK default alone would cut every board call at 60 s with -32001 before the daemon returned the job id.
 */
export function proxyRequestTimeoutMs(method: string, hint: McpClientHint | undefined): number {
  if (method !== "tools/call") return DEFAULT_REQUEST_TIMEOUT_MSEC;
  const wait = durableWaitForClient(hint) ?? DURABLE_WAIT_MAX_MS;
  return Math.max(DEFAULT_REQUEST_TIMEOUT_MSEC, wait + PROXY_REPLY_MARGIN_MS, (hint?.toolTimeoutSec ?? 0) * 1000);
}

export type ForwardOptions = {
  projectDir: string | null;
  toolTimeoutSec?: number;
  /** Optional accessor for the current upstream MCP session id (for disconnect reporting). */
  sessionId?: () => string | undefined;
  /** Override of `proxyRequestTimeoutMs` (tests). */
  timeoutMs?: (method: string, hint: McpClientHint | undefined) => number;
};

function isUpstreamDisconnectError(error: unknown): boolean {
  const msg = errMsg(error);
  return /connection closed|ECONNRESET|ECONNREFUSED|ConnectionRefused|fetch failed|socket hang up|terminated|stream closed|EOF|network error|aborted/i.test(
    msg,
  );
}

function extractJobIdFromText(text: string | undefined): string | null {
  if (!text) return null;
  const match = /\b(bj-[0-9a-z]+-[0-9a-z]+|job_[0-9a-zA-Z_-]+)\b/.exec(text);
  return match ? match[1]! : null;
}

/**
 * Relays every host request the downstream server does not handle itself to the upstream (daemon) client: the detected
 * project and the host's name are added to tool calls, progress comes back under the host's own progressToken (the SDK
 * replaces it upstream with its message id, so tokens never clash), the host's cancellation aborts the upstream request,
 * and the timeout is the session's durable wait plus a margin, reset by each progress notification.
 */
const GLOBAL_TOOLS_NO_PROJECT_ARG: ReadonlySet<string> = new Set([
  "fabplane_status",
  "read_guide",
  "engine_setup",
  "python_info",
  "request_project_creation",
]);

export function forwardRequests(downstream: Server, upstream: () => Promise<Client>, opts: ForwardOptions): void {
  const Any = z.looseObject({});
  const toolsWithoutProjectArg = new Set<string>(GLOBAL_TOOLS_NO_PROJECT_ARG);
  downstream.fallbackRequestHandler = async (request, extra) => {
    const client = await upstream();
    const params = { ...((request.params as Record<string, unknown> | undefined) ?? {}) };
    const meta = { ...((params["_meta"] as Record<string, unknown> | undefined) ?? {}) };
    const hostToken = meta["progressToken"] as string | number | undefined;
    delete meta["progressToken"];
    let hint: McpClientHint | undefined;
    const toolName =
      request.method === "tools/call" && typeof params["name"] === "string" ? params["name"] : "";
    if (request.method === "tools/call") {
      // Inject the detected project only for project-scoped tools that accept a `project` argument.
      if (opts.projectDir && !toolsWithoutProjectArg.has(toolName)) {
        const args = (params["arguments"] as Record<string, unknown> | undefined) ?? {};
        if (args["project"] === undefined) params["arguments"] = { ...args, project: opts.projectDir };
      }
      // The daemon sees this proxy, not the host: name the host so board jobs wait within its tool timeout.
      const host = downstream.getClientVersion();
      hint = {
        ...(host?.name ? { name: host.name } : {}),
        ...(host?.version ? { version: host.version } : {}),
        ...(opts.toolTimeoutSec ? { toolTimeoutSec: opts.toolTimeoutSec } : {}),
      };
      meta[MCP_CLIENT_META] = hint;
    }
    if (Object.keys(meta).length) params["_meta"] = meta;
    else delete params["_meta"];
    let observedJobId: string | null = null;
    if (request.method === "tools/call") {
      const args = params["arguments"] as Record<string, unknown> | undefined;
      if (typeof args?.["jobId"] === "string") observedJobId = args["jobId"];
    }
    let result: unknown;
    try {
      result = await client.request({ method: request.method, params }, Any as never, {
        timeout: (opts.timeoutMs ?? proxyRequestTimeoutMs)(request.method, hint),
        resetTimeoutOnProgress: true,
        signal: extra.signal,
        // Always registered, so the daemon heartbeats and the timeout resets; relayed only when the host asked for progress.
        onprogress: (progress) => {
          const msg = (progress as { message?: string }).message;
          const foundJob = extractJobIdFromText(msg);
          if (foundJob) observedJobId = foundJob;
          if (hostToken === undefined) return;
          void extra
            .sendNotification({ method: "notifications/progress", params: { ...progress, progressToken: hostToken } })
            .catch(() => {});
        },
      });
    } catch (error) {
      if (request.method === "tools/call" && !extra.signal.aborted && isUpstreamDisconnectError(error)) {
        const sessionId = opts.sessionId?.() ?? null;
        const details = {
          code: "daemon_disconnected",
          interrupted: true,
          replayed: false,
          secondWriterStarted: false,
          tool: toolName || null,
          sessionId,
          jobId: observedJobId,
          projectDir: opts.projectDir,
          cause: errMsg(error),
          nextAction:
            "Reconnect to the daemon, inspect the current project revision or run job_control to reconcile observed state before retrying. Do not blindly replay writes.",
        };
        const summary =
          `Daemon connection interrupted during ${toolName || "tool call"}` +
          `${sessionId ? ` (session ${sessionId})` : ""}` +
          `${observedJobId ? ` [job ${observedJobId}]` : ""}. ` +
          `No write was replayed and no second writer was started. Reconnect and inspect the current revision or reconcile pending jobs before retrying.`;
        return {
          isError: true,
          content: [{ type: "text", text: summary }],
          structuredContent: details,
        } as never;
      }
      throw error;
    }
    if (request.method === "tools/list" && result && typeof result === "object" && Array.isArray((result as { tools?: unknown[] }).tools)) {
      for (const t of (result as { tools: Array<{ name?: string; inputSchema?: { properties?: Record<string, unknown> } }> }).tools) {
        if (typeof t?.name === "string") {
          if (t.inputSchema?.properties && "project" in t.inputSchema.properties) {
            toolsWithoutProjectArg.delete(t.name);
          } else {
            toolsWithoutProjectArg.add(t.name);
          }
        }
      }
    }
    return result as never;
  };
}

async function standalone(
  opts: McpStdioOptions,
  projectDir: string | null,
  requestedMode: AccessMode,
  requestedDomains: readonly McpDomainId[],
  setupOnly = false,
): Promise<void> {
  const config = resolveConfig({ ...(opts.dataDir ? { dataDir: opts.dataDir } : {}) });
  await mkdir(config.home, { recursive: true });
  const bus = new EventBus();
  const store = Store.open(config.dbPath);
  try {
    const auth = await createAuth({
      mode: config.authMode,
      channel: config.channel,
      home: config.home,
      apiOrigin: config.apiOrigin,
      emit: () => {},
    });
    const projects = new ProjectStore(store.projects, config.projectsDir, (e) => bus.emit(e), {
      watch: false,
    });
    await projects.init();
    // Standalone: persist route frames under FABDESK_HOME/cinema too so the GUI can replay them later.
    bus.subscribe(["route.*"], (events) => {
      for (const ev of events) {
        const e = ev.event;
        const runId =
          e.topic === "route.meta"
            ? e.meta.runId
            : e.topic === "route.static"
              ? e.static.runId
              : e.topic === "route.frame"
                ? e.frame.runId
                : e.topic === "route.done"
                  ? e.result.runId
                  : null;
        if (!runId) continue;
        const line =
          JSON.stringify(
            e.topic === "route.done"
              ? { kind: "result", runId, result: e.result }
              : e.topic === "route.meta"
                ? e.meta
                : e.topic === "route.static"
                  ? e.static
                  : e.topic === "route.frame"
                    ? e.frame
                    : e,
          ) + "\n";
        const path = join(config.home, "cinema", `${runId}.jsonl`);
        void mkdir(join(config.home, "cinema"), { recursive: true })
          .then(() =>
            Bun.file(path)
              .exists()
              .then(async (ex) => {
                const prev = ex ? await Bun.file(path).text() : "";
                await Bun.write(path, prev + line);
              }),
          )
          .catch(() => {});
      }
    });
    const { createServices } = await import("./services");
    const services = await createServices({
      version: config.version,
      runtimeId: config.runtimeId ?? `standalone-${process.pid}`,
      runtimeMode: "standalone",
      channel: config.channel,
      settings: () => store.settings.get(),
      projects,
      bus,
      routeRuns: store.routeRuns,
      principal: () => auth.principal(),
      home: config.home,
      token: config.token,
      appBridgeFile: locateAppBridgeFile(config.handshakePath),
    });
    try {
      const storedToken =
        auth.mode === "local"
          ? storedCredentialToken({ home: config.home, apiOrigin: config.apiOrigin })
          : () => null;
      services.cloud = createCloudService({
        apiOrigin: config.apiOrigin,
        token: () => auth.token() ?? storedToken(),
        settings: () => store.settings.get(),
      });
      // Only an explicit project and edit request can enter setup. Unresolved,
      // non-empty and missing targets still fail closed.
      const allowSetup = opts.mode === "edit" && requestedMode === "edit" && Boolean(opts.project);
      const empty = allowSetup && projectDir && (await readdir(projectDir).catch(() => null))?.length === 0;
      let defaultProject = projectDir && !empty
        ? await resolveSessionProject(projectDir, ref => projects.resolve(ref))
        : null;
      const native = defaultProject?.externalKicad;
      const setup = allowSetup && projectDir && (empty || (native?.boardPcb && native.boardSch && native.boardPro))
        ? defaultProject?.dir ?? await realpath(projectDir) : null;
      if (setupOnly && !setup) {
        throw new ToolError("Project is not eligible for local setup. Reconnect in review mode or select a complete design.", "precondition");
      }
      let settingUp = Boolean(setup);
      const surface = await resolveMcpSessionSurface({
        uiRegistry: () => createUiToolRegistry(),
        inProject: Boolean(defaultProject || setup),
        defaultApps: opts.apps ? "on" : "auto",
        mode: native && !setup ? "review" : requestedMode,
        domains: requestedDomains,
      });
      const context = createContextFactory({
        services,
        projects,
        tokens: new TokenSet(config.token),
        defaultProject: async () => defaultProject,
        accessMode: surface.accessMode,
      });
      const setupInstructions = setup
        ? (native
            ? "The selected KiCad source is read-only. For edits use project_import_copy with user approval. After import refresh tools/list and verify fabplane_status before editing.\n"
            : "Start by calling project_create({}) to initialize this empty directory as an editable FabPlane project, then proceed directly with circuit_build and the design tools in the same session.\n")
        : "";
      const server = new McpServer(
        { name: "fabdesk", title: "fabPlane", version: config.version, icons: FABDESK_SERVER_ICONS },
        {
          instructions: setupInstructions + surface.instructions,
          maxToolInputElements: MCP_MAX_TOOL_INPUT_ELEMENTS,
        },
      );
      const preInitReadOnlyTools = new Set([
        "fabplane_status",
        "project_status",
        "read_guide",
        "parts_search",
        "part_describe",
        "engine_setup",
        "python_info",
      ]);
      const attachment = attachToRegistry(server, surface.registry, req => {
        if (!setup) return context(req);
        if (settingUp && !native && !preInitReadOnlyTools.has(req.def.name)) {
          throw new ToolError(
            "This empty directory is not initialized yet. Call project_create({}) first to initialize it as an editable FabPlane project, then retry.",
            "precondition",
          );
        }
        if (req.projectRef && ![defaultProject?.dir, defaultProject?.id, defaultProject?.name].includes(req.projectRef))
          throw new ToolError("Use the currently selected project. Check fabplane_status.", "precondition");
        return context({ ...req, projectRef: undefined, accessMode: settingUp ? "review" : surface.accessMode });
      }, {
        ...surface.attachOptions,
        ...(setup ? {
          toolsOnly: true,
          // Plain KiCad sources stay strictly review-only until approved import; empty edit folders
          // expose the full design toolset up front so clients that cache tools/list (e.g. Codex)
          // can proceed immediately after project_create({}) without a mid-turn refresh (#186).
          ...(native ? {
            initialTools: surface.registry.list().filter(def => isToolAllowedInMode(def, "review")).map(def => def.name),
          } : {}),
        } : {}),
        durableWaitMs: (client) =>
          durableWaitForClient(client, { ...(opts.toolTimeoutSec ? { toolTimeoutSec: opts.toolTimeoutSec } : {}) }),
      });
      if (setup) registerStandaloneSetup(server, {
        directory: setup,
        source: defaultProject,
        ...(opts.approveImportCopy ? { approved: opts.approveImportCopy } : {}),
        cli: signal => services.kicad.resolveCli(signal),
        activate: async dir => {
          const project = await resolveSessionProject(dir, ref => projects.resolve(ref));
          if (project.externalKicad) throw new ToolError("Could not open editable project.", "precondition");
          defaultProject = project;
          settingUp = false;
          for (const tool of attachment.registered.values()) if (!tool.enabled) tool.enable();
        },
      });
      await serveStdio(server);
    } finally {
      await services.dispose().catch(error => logger.warn("cleanup failed", { error: errMsg(error) }));
    }
  } finally {
    store.close();
  }
}
