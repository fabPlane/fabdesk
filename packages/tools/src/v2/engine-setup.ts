/**
 * Shared engine setup, trusted plan-bound approval, and safe task continuation (PR 7B).
 *
 * Used by:
 * - `engine_setup` (explicit plan / install / verify through MCP)
 * - `board_route` (pre-flight resolution, consent, install, verification, and once-only continuation)
 * - `board-host.ts` (`engineEnsurer` / `placerEnsurer` implicit ensure paths)
 */
import { existsSync } from "node:fs";
import { z } from "zod/v4";
import type { RouterCatalogId } from "@fabdesk/protocol";
import { assertEditAccess } from "../access-policy";
import { designFileHashes } from "../board-adopt";
import { inspectExternalKicadLocks } from "../kicad-locks";
import { defineTool, ToolError, type ToolContext } from "../registry";
import {
  formatEngineApprovalPrompt,
  sharedEngineConsentManager,
  type EngineConsentSource,
  type EngineInstallPlan,
} from "../routers/consent";
import { routerRuntime } from "../routers/runtime";
import { ok } from "../tools/common";

export type EngineContinuationGuard = {
  projectDir: string;
  pcbRel: string;
  expectedHashes: Record<string, string>;
  requireEditAccess?: boolean;
};

export type EngineReadyReceipt = {
  id: RouterCatalogId;
  path: string | null;
  ready: boolean;
  alreadyInstalled: boolean;
  installed: boolean;
  verified: boolean;
  consentSource?: EngineConsentSource;
  plan?: EngineInstallPlan;
  restartDeferred?: boolean;
};

function listReadyAlternatives(
  ctx: ToolContext,
  exclude: RouterCatalogId,
  bridgeStatus?: { ok: boolean; kicadCliExists?: boolean; routers?: Partial<Record<"fab_router" | "freerouting", { ok: boolean }>> } | null,
): RouterCatalogId[] {
  const routers = ctx.services.routers;
  if (!routers) return [];
  const out: RouterCatalogId[] = [];
  for (const id of ["freerouting", "fab_router", "krt", "tracemaker"] as const) {
    if (id === exclude) continue;
    const snap = routers.get(id);
    if (id === "freerouting" || id === "fab_router") {
      if (routerRuntime(id, snap, bridgeStatus ?? undefined).ready) out.push(id);
    } else if (snap.ready) {
      out.push(id);
    }
  }
  return out;
}

/**
 * Resolve an optional routing/engineering engine before starting a write:
 * 1. Reuse immediately if already installed (offline-safe, zero prompts).
 * 2. Never install over a broken user override, never install offline, never silently substitute.
 * 3. Enforce `autoInstallEngines` (`false` suppresses prompts; `true` offers setup and STILL requires
 *    trusted user confirmation bound to `(sessionId, planDigest)`).
 * 4. Respect prior decline in the same session without re-prompting.
 * 5. Verify the installed backend, then recheck access, KiCad locks, and board revision before continuation.
 */
export async function ensureEngineReadyWithConsent(
  ctx: ToolContext,
  id: RouterCatalogId,
  opts: {
    explicit?: boolean;
    reason?: string;
    bridgeStatus?: { ok: boolean; kicadCliExists?: boolean; routers?: Partial<Record<"fab_router" | "freerouting", { ok: boolean }>> } | null;
    continuation?: EngineContinuationGuard;
    verifyBackend?: (id: RouterCatalogId, path: string | null) => Promise<{ ok: boolean; detail?: string }>;
  } = {},
): Promise<EngineReadyReceipt> {
  const routers = ctx.services.routers;
  if (!routers) {
    throw new ToolError(
      `No router registry is available to resolve or install "${id}".`,
      "unavailable",
      { code: "registry_unavailable", engine: id },
    );
  }

  const snap = routers.get(id);
  const bridgeReady =
    (id === "freerouting" || id === "fab_router") &&
    routerRuntime(id, snap, opts.bridgeStatus ?? undefined).ready;

  // 1. Reuse already-installed / bridge-ready engine immediately (works offline, zero prompts).
  const needsJava = id === "freerouting" && routers.planInstall?.(id).items.some(item => item.id === "java");
  if (bridgeReady || (snap.ready && snap.path && !needsJava)) {
    return {
      id,
      path: snap.path ?? null,
      ready: true,
      alreadyInstalled: true,
      installed: false,
      verified: true,
    };
  }

  const alternatives = listReadyAlternatives(ctx, id, opts.bridgeStatus);

  // 2. Bundled-only engines (e.g. fab_router) cannot be downloaded; offer alternatives without silent substitution.
  if (id === "fab_router") {
    throw new ToolError(
      `Requested router "fab_router" is not available in this runtime.${alternatives.length ? ` Available alternatives: ${alternatives.join(", ")}.` : ""}`,
      "unavailable",
      { code: "engine_not_installable", engine: id, alternatives },
    );
  }

  // 3. Never install over a broken user override.
  if (snap.overriddenBy && !snap.ready) {
    throw new ToolError(
      `${snap.displayName} override (${snap.overriddenBy}) is set but unusable: ${snap.error ?? snap.installHint}. Fix or clear it; refusing to install over an explicit override.`,
      "precondition",
      { code: "broken_override", engine: id, overriddenBy: snap.overriddenBy, alternatives },
    );
  }

  const reason = opts.reason ?? `Install ${snap.displayName} for the requested engineering operation`;
  const plan = routers.planInstall
    ? routers.planInstall(id, { reason })
    : {
        engine: id,
        reason,
        items: [
          {
            id,
            displayName: snap.displayName,
            version: snap.version ?? null,
            source: snap.homepage,
            downloadBytes: null,
            installLocation: `routers/${id}`,
            license: snap.license,
            required: true,
            alreadyInstalled: false,
          },
        ],
        totalDownloadBytes: null,
        installLocation: `routers/${id}`,
        restartImpact: id === "freerouting" ? ("bridge_restart_when_idle" as const) : ("none" as const),
        manualCommand: `fabdesk-core engine install ${id}`,
        planDigest: `sha256:fallback-${id}`,
      };

  // 4. Respect offline mode.
  if (process.env["FABDESK_OFFLINE"] === "1") {
    throw new ToolError(
      `Offline mode (FABDESK_OFFLINE=1): ${snap.displayName} is not installed locally. Install when online with \`${plan.manualCommand}\`.`,
      "unavailable",
      { code: "offline", engine: id, plan, manualCommand: plan.manualCommand, alternatives },
    );
  }

  // 5. Policy migration: `autoInstallEngines: false` suppresses automatic setup offers (never prompts).
  if (!opts.explicit && ctx.services.settings().autoInstallEngines === false) {
    throw new ToolError(
      `${snap.displayName} is not installed and automatic setup offers are off (Settings autoInstallEngines=false). Run \`${plan.manualCommand}\` or enable setup offers in Settings → Routers.${alternatives.length ? ` Available alternatives: ${alternatives.join(", ")}.` : ""}`,
      "precondition",
      {
        code: "auto_install_disabled",
        engine: id,
        plan,
        manualCommand: plan.manualCommand,
        alternatives,
      },
    );
  }

  // 6. Session refusal suppression: never re-prompt for a previously declined plan in the same session.
  const sessionId = ctx.session?.id ?? "default-session";
  const consent = ctx.services.engineConsent ?? sharedEngineConsentManager();
  if (consent.isDeclined(sessionId, plan.planDigest)) {
    throw new ToolError(
      `Installation of ${snap.displayName} (${plan.planDigest}) was previously declined in this session; not prompting again. Manual setup: \`${plan.manualCommand}\`.${alternatives.length ? ` Available alternatives: ${alternatives.join(", ")}.` : ""}`,
      "precondition",
      {
        code: "user_declined",
        repromptSuppressed: true,
        engine: id,
        plan,
        manualCommand: plan.manualCommand,
        alternatives,
      },
    );
  }

  // 7. Request trusted user approval (MCP form elicitation or Fabdesk native approval UI).
  const requester = ctx.session?.requestEngineApproval ?? ctx.services.requestEngineApproval;
  if (!requester || process.env["FABDESK_NONINTERACTIVE"] === "1") {
    throw new ToolError(
      `${snap.displayName} is not installed and this client cannot collect trusted installation approval. Run manually: \`${plan.manualCommand}\`.${alternatives.length ? ` Available alternatives: ${alternatives.join(", ")}.` : ""}`,
      "unavailable",
      {
        code: "approval_unavailable",
        engine: id,
        plan,
        manualCommand: plan.manualCommand,
        alternatives,
      },
    );
  }

  ctx.progress(0.05, `requesting user approval to install ${snap.displayName} (${plan.planDigest})`);
  const decision = await requester(plan, ctx.signal);
  if (decision.decision === "declined") {
    consent.recordDecline(sessionId, plan.planDigest);
    throw new ToolError(
      `Installation of ${snap.displayName} was declined. Project and installation left untouched. Manual setup: \`${plan.manualCommand}\`.${alternatives.length ? ` Available alternatives: ${alternatives.join(", ")}.` : ""}`,
      "precondition",
      {
        code: "user_declined",
        engine: id,
        plan,
        manualCommand: plan.manualCommand,
        alternatives,
      },
    );
  }
  if (decision.decision === "cancelled") {
    throw new ToolError(
      `Installation approval for ${snap.displayName} was cancelled. Manual setup: \`${plan.manualCommand}\`.`,
      "cancelled",
      {
        code: "approval_cancelled",
        engine: id,
        plan,
        manualCommand: plan.manualCommand,
        alternatives,
      },
    );
  }
  if (decision.decision === "unavailable") {
    throw new ToolError(
      `${snap.displayName} is not installed and trusted approval is unavailable (${decision.reason}). Run manually: \`${plan.manualCommand}\`.${alternatives.length ? ` Available alternatives: ${alternatives.join(", ")}.` : ""}`,
      "unavailable",
      {
        code: "approval_unavailable",
        reason: decision.reason,
        engine: id,
        plan,
        manualCommand: plan.manualCommand,
        alternatives,
      },
    );
  }

  // 8. Mint single-use server-side grant bound to `(sessionId, planDigest)` and run verified installer.
  consent.issueGrant(sessionId, plan.planDigest, decision.source);
  const ensured = await routers.ensure(id, {
    explicit: true,
    reason,
    signal: ctx.signal,
    consent: { sessionId, planDigest: plan.planDigest, manager: consent },
    onLine: (line) => ctx.progress(0.15, line),
  });

  if (!ensured.path) {
    const errCode =
      ensured.code === "cancelled"
        ? "cancelled"
        : ensured.code === "plan_changed_reapproval_required" ||
            ensured.code === "consent_replay_rejected" ||
            ensured.code === "consent_required"
          ? "precondition"
          : "unavailable";
    throw new ToolError(
      ensured.why ?? `${snap.displayName} installation did not complete. Manual setup: \`${plan.manualCommand}\`.`,
      errCode,
      {
        code: ensured.code ?? "install_failed",
        engine: id,
        plan: ensured.plan ?? plan,
        manualCommand: plan.manualCommand,
        alternatives,
      },
    );
  }

  // 9. Verify the installed backend before resuming any task.
  ctx.progress(0.25, `verifying installed ${snap.displayName} backend`);
  const verified = opts.verifyBackend
    ? await opts.verifyBackend(id, ensured.path)
    : {
        ok: existsSync(ensured.path) && routers.get(id).ready,
        detail: existsSync(ensured.path) ? `verified ${ensured.path}` : `installed path missing: ${ensured.path}`,
      };
  if (!verified.ok) {
    throw new ToolError(
      `${snap.displayName} installed at ${ensured.path} but backend verification failed (${verified.detail ?? "unknown error"}). Prior working state preserved where available.`,
      "unavailable",
      {
        code: "verification_failed",
        engine: id,
        path: ensured.path,
        detail: verified.detail ?? null,
        plan,
        manualCommand: plan.manualCommand,
        alternatives,
      },
    );
  }

  // 10. Safe continuation rechecks before resuming the original request.
  if (opts.continuation) {
    if (ctx.signal.aborted) {
      throw new ToolError("Operation cancelled after engine installation.", "cancelled", {
        code: "cancelled",
        engine: id,
        installed: true,
      });
    }
    if (opts.continuation.requireEditAccess !== false) {
      assertEditAccess(ctx, "resume routing after engine installation");
    }
    const locks = await inspectExternalKicadLocks(opts.continuation.projectDir, {
      pcb: opts.continuation.pcbRel,
    });
    if (locks.length > 0) {
      throw new ToolError(
        `${snap.displayName} was installed and verified, but an external KiCad lock appeared (${locks.map((l) => l.path).join(", ")}) before resuming. Inspect the saved board and retry explicitly.`,
        "precondition",
        {
          code: "kicad_lock_active",
          engine: id,
          installed: true,
          verified: true,
          locks,
        },
      );
    }
    const currentHashes = await designFileHashes(opts.continuation.projectDir, {
      pcb: opts.continuation.pcbRel,
    });
    const changed = Object.entries(opts.continuation.expectedHashes).some(
      ([file, hash]) => currentHashes[file] !== hash,
    );
    if (changed) {
      throw new ToolError(
        `${snap.displayName} was installed and verified, but the saved board changed while waiting for setup. Refusing to resume against a stale revision; inspect the current board and retry.`,
        "precondition",
        {
          code: "board_changed_during_setup",
          engine: id,
          installed: true,
          verified: true,
          expectedHashes: opts.continuation.expectedHashes,
          currentHashes,
        },
      );
    }
  }

  return {
    id,
    path: ensured.path,
    ready: true,
    alreadyInstalled: false,
    installed: Boolean(ensured.installed),
    verified: true,
    consentSource: decision.source,
    plan,
    restartDeferred: plan.restartImpact === "bridge_restart_deferred",
  };
}

export const engine_setup = defineTool({
  name: "engine_setup",
  toolset: "core",
  scope: "global",
  title: "Engine setup",
  description:
    "Plan, install (with trusted user approval), or verify optional engineering engines (freerouting, krt, tracemaker, atlc). Planning and verification never download or write files.",
  inputSchema: {
    action: z.enum(["plan", "install", "verify"]).default("plan"),
    engine: z.enum(["freerouting", "krt", "tracemaker", "atlc"]),
    reason: z.string().max(200).optional(),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  longRunning: true,
  handler: async (args, ctx) => {
    const routers = ctx.services.routers;
    if (!routers) {
      throw new ToolError("Router registry is unavailable in this runtime.", "unavailable", {
        code: "registry_unavailable",
        engine: args.engine,
      });
    }
    const snap = routers.get(args.engine);
    if (args.action === "plan") {
      const plan = routers.planInstall
        ? routers.planInstall(args.engine, { ...(args.reason ? { reason: args.reason } : {}) })
        : null;
      if (!plan) {
        throw new ToolError(`Unable to build installation plan for ${args.engine}.`, "unavailable");
      }
      const ready = snap.ready && !plan.items.some(item => item.id === "java");
      return ok(
        ready
          ? `${snap.displayName} is already installed at ${snap.path ?? "managed location"} (ready). No download needed.`
          : `${formatEngineApprovalPrompt(plan)}\nManual command: ${plan.manualCommand}`,
        {
          action: "plan",
          engine: args.engine,
          ready,
          path: snap.path ?? null,
          plan,
        },
      );
    }
    if (args.action === "verify") {
      const verified = Boolean(!(args.engine === "freerouting" && routers.planInstall?.(args.engine).items.some(item => item.id === "java")) && snap.ready && (!snap.path || existsSync(snap.path)));
      return ok(
        verified
          ? `${snap.displayName} verified ready (${snap.path ?? "bridge"}).`
          : `${snap.displayName} is not ready (${snap.error ?? snap.installHint}).`,
        {
          action: "verify",
          engine: args.engine,
          ready: verified,
          state: snap.state,
          path: snap.path ?? null,
          ...(snap.versionInstalled ? { version: snap.versionInstalled } : {}),
          ...(snap.error ? { error: snap.error } : {}),
        },
      );
    }
    const receipt = await ensureEngineReadyWithConsent(ctx, args.engine, {
      explicit: true,
      ...(args.reason ? { reason: args.reason } : {}),
    });
    return ok(
      receipt.alreadyInstalled
        ? `${snap.displayName} is already installed and verified (${receipt.path ?? "ready"}).`
        : `Installed and verified ${snap.displayName} at ${receipt.path} (consent: ${receipt.consentSource}).`,
      {
        action: "install",
        ...receipt,
      },
    );
  },
});
