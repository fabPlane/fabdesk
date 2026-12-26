/**
 * MCP adapter: registers the agent ToolRegistry on an `McpServer` (flat v2 tools by default).
 * Desktop/MCP-Apps UI callbacks dispatch through an isolated `uiRegistry` without leaking UI tools
 * into the agent's `tools/list`.
 */
import { readFile, stat } from "node:fs/promises";
import {
  McpServer,
  ResourceTemplate,
  type RegisteredTool,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type {
  CallToolResult,
  GetPromptResult,
  ReadResourceResult,
  ServerNotification,
  ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";
import { PROJECT_FILES, exists, readJsonOrNull } from "../fs";
import {
  TOOLSETS,
  ToolError,
  type ContextFactory,
  type ToolContext,
  type ToolDef,
  type ToolOutput,
  type ToolRegistry,
  type ToolSession,
  type ToolsetId,
} from "../registry";
import { p } from "../tools/common";
import { registerMcpApps, type McpAppsMode } from "./mcp-apps";
import { readProjectStatusEvidence } from "../tools/project-status-evidence";
import {
  formatEngineApprovalPrompt,
  type EngineApprovalDecision,
  type EngineApprovalRequester,
  type EngineInstallPlan,
} from "../routers/consent";

/** How often a long-running tool repeats its last progress so the MCP client does not call it idle. */
export const MCP_PROGRESS_HEARTBEAT_MS = 30_000;
const heartbeatMs = (): number =>
  Number(process.env["FABDESK_MCP_HEARTBEAT_MS"]) || MCP_PROGRESS_HEARTBEAT_MS;

export const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;
/** Avoid dumping 100 KB–1 MB raw SVG XML text straight into LLM tool-result context. */
export const MAX_INLINE_SVG_BYTES = 16 * 1024;

/**
 * The client a session serves. A proxy (the stdio `fabdesk mcp`) opens the session itself, so it names the host it
 * relays for in each tools/call's `_meta[MCP_CLIENT_META]`; otherwise it is the client's own `initialize` clientInfo.
 * `toolTimeoutSec` is the host's per-call timeout when the proxy was told it (`fabdesk mcp --tool-timeout`).
 */
export const MCP_CLIENT_META = "fabdesk/client";
export type McpClientHint = { name?: string; version?: string; toolTimeoutSec?: number };

function clientHintFrom(meta: Record<string, unknown> | undefined): McpClientHint | undefined {
  const raw = meta?.[MCP_CLIENT_META];
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  return {
    ...(typeof r["name"] === "string" ? { name: r["name"] } : {}),
    ...(typeof r["version"] === "string" ? { version: r["version"] } : {}),
    ...(typeof r["toolTimeoutSec"] === "number" && r["toolTimeoutSec"] > 0 ? { toolTimeoutSec: r["toolTimeoutSec"] } : {}),
  };
}

export type McpAttachment = {
  session: ToolSession;
  registered: Map<string, RegisteredTool>;
};

export type AttachOptions = {
  sessionId?: string;
  /** Toolsets enabled from the start; `core` is always enabled. */
  initialToolsets?: ToolsetId[];
  /** Exact initial registry tools. Used by clients that snapshot the list at turn start. */
  initialTools?: string[];
  mapToolArgs?: (name: string, args: Record<string, unknown>) => Record<string, unknown>;
  /** Toolsets excluded from MCP registration. */
  excludeToolsets?: readonly ToolsetId[];
  /** Skip resources (e.g. lightweight test servers). */
  toolsOnly?: boolean;
  /** MCP Apps views and OpenAI extensions (`mcp-apps.ts`). Default `auto`; off with `toolsOnly`. */
  apps?: McpAppsMode;
  /** Isolated UI-only registry used by MCP Apps (`fabdesk_ui_call`); defaults to `registry`. */
  uiRegistry?: ToolRegistry;
  /** Optional MCP domains enabled for this session (always includes `"core"`). */
  domains?: readonly string[];
  /** Optional fallback approval hook (e.g. Fabdesk native desktop approval card) when the MCP client does not support form elicitation. */
  fallbackEngineApproval?: EngineApprovalRequester;
  /** The durable wait for this session's client (`ToolSession.durableWaitMs`); undefined keeps the default. */
  durableWaitMs?: (client: McpClientHint | undefined) => number | undefined;
};

export function attachToRegistry(
  server: McpServer,
  registry: ToolRegistry,
  ctxFactory: ContextFactory,
  opts: AttachOptions = {},
): McpAttachment {
  const excludedToolsets = new Set<ToolsetId>(opts.excludeToolsets ?? []);
  const initialTools = opts.initialTools ? new Set(opts.initialTools) : null;
  // With an exact start list, a toolset counts as enabled only when that list exposes all of it; otherwise
  // `load_toolset` on a half-listed toolset (circuit, verify in a `start=board` session) would look done and add nothing.
  const covered = (id: ToolsetId) =>
    !excludedToolsets.has(id) &&
    (!initialTools || registry.byToolset(id).every((def) => initialTools.has(def.name)));
  const enabled = new Set<ToolsetId>(
    (["core", ...(opts.initialToolsets ?? [])] as ToolsetId[]).filter(
      (id) => !excludedToolsets.has(id) && (id === "core" || covered(id)),
    ),
  );
  const registered = new Map<string, RegisteredTool>();
  const sessionId = opts.sessionId ?? crypto.randomUUID();
  let announced: McpClientHint | undefined;
  const noteClient = (meta: Record<string, unknown> | undefined) => {
    announced = clientHintFrom(meta) ?? announced;
  };
  const clientName = (): string | undefined => announced?.name ?? (server.server.getClientVersion() as McpClientHint | undefined)?.name;
  const waitFor = opts.durableWaitMs;
  const requestEngineApproval: EngineApprovalRequester = async (
    plan: EngineInstallPlan,
    signal: AbortSignal,
  ): Promise<EngineApprovalDecision> => {
    if (process.env["FABDESK_NONINTERACTIVE"] === "1") {
      return { decision: "unavailable", reason: "Session is running in non-interactive mode (FABDESK_NONINTERACTIVE=1)." };
    }
    const caps = server.server.getClientCapabilities();
    const elicitation = caps?.elicitation as { form?: unknown } | undefined;
    const supportsForm =
      Boolean(elicitation) &&
      (elicitation?.form !== undefined || Object.keys(elicitation ?? {}).length === 0);
    if (supportsForm) {
      try {
        const res = await server.server.elicitInput(
          {
            mode: "form",
            message: formatEngineApprovalPrompt(plan),
            requestedSchema: {
              type: "object",
              properties: {
                confirm: {
                  type: "boolean",
                  title: "Approve installation",
                  description: `Confirm downloading and installing ${plan.engine} (plan ${plan.planDigest})`,
                },
              },
              required: ["confirm"],
            },
          },
          { signal },
        );
        if (res.action === "accept" && res.content?.["confirm"] === true) {
          return { decision: "approved", source: "mcp_elicitation" };
        }
        if (res.action === "cancel") {
          return { decision: "cancelled", reason: "User cancelled the installation prompt." };
        }
        return { decision: "declined", reason: "User declined the installation plan." };
      } catch (error) {
        if (signal.aborted) {
          return { decision: "cancelled", reason: "Installation approval cancelled." };
        }
        const msg = error instanceof Error ? error.message : String(error);
        if (opts.fallbackEngineApproval) {
          return opts.fallbackEngineApproval(plan, signal);
        }
        return { decision: "unavailable", reason: `Host elicitation failed: ${msg}` };
      }
    }
    if (opts.fallbackEngineApproval) {
      return opts.fallbackEngineApproval(plan, signal);
    }
    return {
      decision: "unavailable",
      reason: "Connected MCP client does not advertise form elicitation and no native approval UI is available.",
    };
  };

  const session: ToolSession = {
    id: sessionId,
    enabledToolsets: () => TOOLSETS.filter((t) => enabled.has(t) && !excludedToolsets.has(t)),
    enableToolset(id) {
      if (excludedToolsets.has(id)) {
        throw new ToolError(`Toolset "${id}" is not available in this MCP session.`, "not_found");
      }
      enabled.add(id);
      // Every tool of the toolset, even when it is already counted enabled: `core` is, while a start list may hide some
      // of it. `enable()` on a hidden tool emits tools/list_changed; listed tools are left alone.
      for (const def of registry.byToolset(id)) {
        const tool = registered.get(def.name);
        if (tool && !tool.enabled) tool.enable();
      }
    },
    enabledDomains: () => {
      const list = opts.domains ? [...opts.domains] : ["core"];
      return list.includes("core") ? list : ["core", ...list];
    },
    availableTools: () =>
      [...registered.entries()].filter(([, tool]) => tool.enabled).map(([name]) => name),
    requestEngineApproval,
    ...(waitFor
      ? { durableWaitMs: () => waitFor(announced ?? (server.server.getClientVersion() as McpClientHint | undefined)) }
      : {}),
  };

  for (const def of registry.list()) {
    if (excludedToolsets.has(def.toolset)) continue;
    const tool = server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        // The SDK bundles its own zod 4; runtime-compatible with our zod/v4 schemas (`_zod` present).
        inputSchema: registry.inputObject(def) as unknown as ZodRawShapeCompat,
        annotations: { title: def.title, ...def.annotations },
      },
      async (
        args: Record<string, unknown>,
        extra: RequestHandlerExtra<ServerRequest, ServerNotification>,
      ): Promise<CallToolResult> => {
        noteClient(extra._meta);
        const progressToken = extra._meta?.progressToken;
        let last: { pr: number; note?: string } = { pr: 0 };
        const send = (pr: number, note?: string) => {
          if (progressToken === undefined) return;
          void extra
            .sendNotification({
              method: "notifications/progress",
              params: {
                progressToken,
                progress: Math.round(pr * 100),
                total: 100,
                ...(note ? { message: note } : {}),
              },
            })
            .catch(() => {});
        };
        const progress = (pr: number, note?: string) => {
          last = { pr, ...(note !== undefined ? { note } : {}) };
          send(pr, note);
        };
        // Claude Code aborts a tool call that is silent for ~5 minutes; a router stuck in one solver
        // phase reports nothing for longer than that, so long-running tools repeat their last
        // progress on a timer while they work.
        const heartbeat =
          def.longRunning && def.mcpHeartbeat !== false && progressToken !== undefined
            ? setInterval(() => send(last.pr, last.note), heartbeatMs())
            : null;
        try {
          const output = await registry.invoke(def.name, opts.mapToolArgs?.(def.name, args) ?? args, (projectRef, _def, board) =>
            ctxFactory({
              def,
              projectRef,
              ...(board ? { board } : {}),
              signal: extra.signal,
              progress,
              session,
              sessionId,
              ...(extra.authInfo?.token ? { token: extra.authInfo.token } : {}),
            }),
          );
          return await toCallToolResult(output, { structured: wantsStructured(output, clientName()) });
        } catch (e) {
          return errorResult(e);
        } finally {
          if (heartbeat) clearInterval(heartbeat);
        }
      },
    );
    registered.set(def.name, tool);
    if (initialTools ? !initialTools.has(def.name) : !enabled.has(def.toolset)) tool.disable();
  }

  if (!opts.toolsOnly) {
    registerResources(server, registry, ctxFactory, session, sessionId);
    registerShoppingPrompt(server);
    const apps = opts.apps ?? "auto";
    if (apps !== "off") {
      registerMcpApps(server, { registry: opts.uiRegistry ?? registry, ctxFactory, session, sessionId }, apps);
    }
  }

  return { session, registered };
}

/** What `/shopping-list <text>` (fabPlane composer) and the `shopping_list` MCP prompt ask of the agent. */
export function shoppingListPromptText(request?: string, project?: string): string {
  return [
    "Manage this project's fabplane.com shopping list and BOM.",
    project
      ? `Project: ${project}.`
      : "Use the currently selected project.",
    "Use board_export (target='bom' or 'bom_jlc') to inspect or regenerate the board BOM, and project.parts.json for off-board hardware.",
    request?.trim()
      ? `Request: ${request.trim()}`
      : "Request: show the current BOM / shopping list status and point out anything that needs a decision.",
  ].join("\n");
}

function registerShoppingPrompt(server: McpServer): void {
  server.registerPrompt(
    "shopping_list",
    {
      title: "Shopping list",
      description:
        "Manage the project's fabplane.com shopping list (BOM cart) and check the team inventory.",
      argsSchema: {
        request: z.string().optional().describe("What to do with the shopping list"),
        project: z.string().optional().describe("Project id, name or path"),
      } as unknown as ZodRawShapeCompat,
    },
    (args: Record<string, unknown>): GetPromptResult => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: shoppingListPromptText(
              typeof args["request"] === "string" ? args["request"] : undefined,
              typeof args["project"] === "string" && args["project"] ? args["project"] : undefined,
            ),
          },
        },
      ],
    }),
  );
}

export function errorResult(e: unknown): CallToolResult {
  const msg =
    e instanceof ToolError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);
  return { isError: true, content: [{ type: "text", text: msg }], ...(e instanceof ToolError && e.data ? { structuredContent: { ...e.data, code: e.code, message: msg } } : {}) };
}

/**
 * Clients that hand the model `structuredContent` instead of the text block when a result has both: Claude Code
 * (2.1.x) does, so a fabdesk agent on Claude read every board tool's JSON (pairs tables, phases) and never the summary
 * written for it, while Codex read the text. For these clients a result that has text leaves the JSON out.
 */
export const STRUCTURED_FIRST_CLIENTS = /^claude-code$/i;

/** Whether a result for this client carries `structuredContent` next to its text. */
export function wantsStructured(output: ToolOutput, clientName: string | undefined): boolean {
  return !(output.text !== undefined && clientName !== undefined && STRUCTURED_FIRST_CLIENTS.test(clientName));
}

export async function toCallToolResult(
  output: ToolOutput,
  opts: { structured?: boolean } = {},
): Promise<CallToolResult> {
  const content: CallToolResult["content"] = [];
  const text =
    output.text ?? (output.json !== undefined ? JSON.stringify(output.json, null, 2) : "ok");
  content.push({ type: "text", text });
  for (const img of output.images ?? []) {
    const st = await stat(img.path).catch(() => null);
    if (!st) {
      content.push({ type: "text", text: `(image missing: ${img.path})` });
      continue;
    }
    if (st.size > MAX_INLINE_IMAGE_BYTES && !img.requiredInline) {
      content.push({
        type: "text",
        text: `Image too large to inline (${st.size} bytes); read it from ${img.path}`,
      });
      continue;
    }
    if (img.mime === "image/svg+xml") {
      if (st.size > MAX_INLINE_SVG_BYTES && !img.requiredInline) {
        content.push({
          type: "text",
          text: `SVG saved to ${img.path} (${st.size} bytes; omitted inline to keep context bounded).`,
        });
      } else {
        content.push({
          type: "resource",
          resource: {
            uri: `file://${img.path}`,
            mimeType: img.mime,
            text: await readFile(img.path, "utf8"),
          },
        });
      }
    } else {
      content.push({
        type: "image",
        data: Buffer.from(await readFile(img.path)).toString("base64"),
        mimeType: img.mime,
        ...(output.imagePresentation ? { _meta: { "fabplane/imagePresentation": output.imagePresentation } } : {}),
      });
    }
  }
  const structured =
    opts.structured !== false &&
    output.json !== undefined &&
    output.json !== null &&
    typeof output.json === "object" &&
    !Array.isArray(output.json)
      ? ({
          ...(output.json as Record<string, unknown>),
          ...(output.imagePresentation ? { _imagePresentation: output.imagePresentation } : {}),
        } as Record<string, unknown>)
      : undefined;
  return {
    content,
    ...(output.imagePresentation ? { _meta: { "fabplane/imagePresentation": output.imagePresentation } } : {}),
    ...(structured ? { structuredContent: structured } : {}),
    ...(output.isError ? { isError: true } : {}),
  };
}

async function contextFor(
  ctxFactory: ContextFactory,
  registry: ToolRegistry,
  session: ToolSession,
  sessionId: string,
  projectRef: string | undefined,
): Promise<ToolContext> {
  const def = registry.get("project_status") as ToolDef;
  return ctxFactory({
    def,
    projectRef,
    signal: new AbortController().signal,
    progress: () => {},
    session,
    sessionId,
  });
}

function registerResources(
  server: McpServer,
  registry: ToolRegistry,
  ctxFactory: ContextFactory,
  session: ToolSession,
  sessionId: string,
): void {
  const listProjects = async () => {
    const ctx = await contextFor(ctxFactory, registry, session, sessionId, undefined);
    return ctx.services.projects.list();
  };
  const project = async (rawId: string) => {
    const decoded = (() => {
      try {
        return decodeURIComponent(rawId);
      } catch {
        return rawId;
      }
    })();
    const ref = decoded === "current" || decoded === "default" ? undefined : decoded;
    const ctx = await contextFor(ctxFactory, registry, session, sessionId, ref);
    if (!ctx.project) throw new ToolError(`project not found: ${decoded}`, "not_found");
    return ctx;
  };
  const text = (uri: URL, mimeType: string, body: string): ReadResourceResult => ({
    contents: [{ uri: uri.href, mimeType, text: body }],
  });

  server.registerResource(
    "project-manifest",
    new ResourceTemplate("fabdesk://project/{id}/manifest", {
      list: async () => ({
        resources: (await listProjects()).map((pr) => ({
          uri: `fabdesk://project/${pr.id}/manifest`,
          name: `${pr.name} manifest`,
          mimeType: "application/json",
        })),
      }),
    }),
    {
      title: "Project manifest",
      description: "fabdesk.json: board settings, router, allowed DRC warnings",
      mimeType: "application/json",
    },
    async (uri, vars) => {
      const ctx = await project(String(vars["id"]));
      return text(uri, "application/json", JSON.stringify(ctx.project!.manifest(), null, 2));
    },
  );

  server.registerResource(
    "project-board-summary",
    new ResourceTemplate("fabdesk://project/{id}/board-summary", {
      list: async () => ({
        resources: (await listProjects()).map((pr) => ({
          uri: `fabdesk://project/${pr.id}/board-summary`,
          name: `${pr.name} board summary`,
          mimeType: "application/json",
        })),
      }),
    }),
    {
      title: "Board summary",
      description: "Build/route/DRC state of the project",
      mimeType: "application/json",
    },
    async (uri, vars) => {
      const ctx = await project(String(vars["id"]));
      const pr = ctx.project!;
      const { lastSourceBuild, lastRelease } = await readProjectStatusEvidence(pr);
      const drc = await readJsonOrNull<{ counts: unknown }>(
        p(pr, PROJECT_FILES.reports, "drc.json"),
      );
      const route = ctx.services.routeRuns.latest(pr.id);
      const summary = {
        contract: { name: "fabdesk.project-board-summary", version: "2.0.0" },
        id: pr.id,
        name: pr.name,
        board: pr.manifest().board,
        router:
          pr.manifest().router === "capacity" ? "fab_router" : (pr.manifest().router ?? "auto"),
        built: await exists(p(pr, PROJECT_FILES.boardPcb)),
        lastSourceBuild,
        lastRelease,
        lastRoute: route
          ? { runId: route.id, status: route.status, open: route.result?.open ?? null }
          : null,
        lastDrc: drc?.counts ?? null,
      };
      return text(uri, "application/json", JSON.stringify(summary, null, 2));
    },
  );

  server.registerResource(
    "project-report",
    new ResourceTemplate("fabdesk://project/{id}/reports/{name}", {
      list: async () => {
        const resources: Array<{ uri: string; name: string; mimeType: string }> = [];
        for (const pr of await listProjects()) {
          for (const n of ["build", "drc", "erc", "gate", "spice"]) {
            if (await exists(p(pr, PROJECT_FILES.reports, `${n}.json`)))
              resources.push({
                uri: `fabdesk://project/${pr.id}/reports/${n}`,
                name: `${pr.name} ${n} report`,
                mimeType: "application/json",
              });
          }
        }
        return { resources };
      },
    }),
    {
      title: "Report",
      description: "A JSON report: build, drc, erc, gate, spice",
      mimeType: "application/json",
    },
    async (uri, vars) => {
      const ctx = await project(String(vars["id"]));
      const rawName = (() => {
        try {
          return decodeURIComponent(String(vars["name"]));
        } catch {
          return String(vars["name"]);
        }
      })();
      const name = rawName.replace(/[^a-z0-9_-]/gi, "");
      const path = p(ctx.project!, PROJECT_FILES.reports, `${name}.json`);
      if (!(await exists(path))) throw new ToolError(`no report ${name}`, "not_found");
      return text(uri, "application/json", await readFile(path, "utf8"));
    },
  );
}
