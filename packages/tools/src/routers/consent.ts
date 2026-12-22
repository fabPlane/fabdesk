/**
 * Server-side plan-bound consent gate for optional engine installation (PR 7B).
 *
 * Security & UX invariants (verified in PR 7A):
 * - An agent's router choice, a model-supplied approval flag, or `autoInstallEngines: true`
 *   can NEVER grant consent to download or install optional software.
 * - Consent is minted server-side only after verified trusted host elicitation (`elicitation/create`)
 *   or native Fabdesk approval UI (`agent.approval_requested`), and is bound to a single-use
 *   `(sessionId, planDigest)` grant.
 * - Any material plan change invalidates the grant (`plan_changed_reapproval_required`);
 *   reusing a grant fails closed (`consent_replay_rejected`).
 * - A user decline is remembered for `(sessionId, planDigest)` so the server never re-prompts
 *   for the same refused plan in the same session, and always returns a copyable `manualCommand`.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { RouterCatalogId, RouterSnapshot } from "@fabdesk/protocol";
import type { RouterCatalogEntry } from "./catalog";

export type EnginePlanItem = {
  id: string;
  displayName: string;
  version: string | null;
  source: string;
  downloadBytes: number | null;
  installLocation: string;
  license?: string;
  required: boolean;
  alreadyInstalled: boolean;
};

export type EngineRestartImpact =
  | "none"
  | "bridge_restart_when_idle"
  | "bridge_restart_deferred";

export type EngineInstallPlan = {
  engine: RouterCatalogId;
  reason: string;
  items: EnginePlanItem[];
  totalDownloadBytes: number | null;
  installLocation: string;
  restartImpact: EngineRestartImpact;
  manualCommand: string;
  planDigest: string;
};

export type EngineConsentSource = "mcp_elicitation" | "fabdesk_approval";

export type EngineApprovalDecision =
  | { decision: "approved"; source: EngineConsentSource }
  | { decision: "declined"; reason?: string }
  | { decision: "cancelled"; reason?: string }
  | { decision: "unavailable"; reason: string };

export type EngineApprovalRequester = (
  plan: EngineInstallPlan,
  signal: AbortSignal,
) => Promise<EngineApprovalDecision>;

export type EngineConsentConsumeResult =
  | { ok: true; source: EngineConsentSource }
  | {
      ok: false;
      code:
        | "consent_required"
        | "consent_replay_rejected"
        | "plan_changed_reapproval_required";
      message: string;
    };

/** Canonical SHA-256 digest of material installation plan fields. */
export function computePlanDigest(
  plan: Omit<EngineInstallPlan, "planDigest" | "reason" | "manualCommand">,
): string {
  const canonical = {
    engine: plan.engine,
    installLocation: plan.installLocation,
    restartImpact: plan.restartImpact,
    totalDownloadBytes: plan.totalDownloadBytes,
    items: plan.items.map((item) => ({
      id: item.id,
      displayName: item.displayName,
      version: item.version,
      source: item.source,
      downloadBytes: item.downloadBytes,
      installLocation: item.installLocation,
      license: item.license ?? null,
      required: item.required,
      alreadyInstalled: item.alreadyInstalled,
    })),
  };
  const hex = createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
  return `sha256:${hex}`;
}

/** Check whether a runnable `java` runtime is available in PATH or JAVA_HOME. */
export function isJavaRuntimeAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  const javaHome = env["JAVA_HOME"]?.trim();
  const candidates = [
    ...(javaHome ? [join(javaHome, "bin", process.platform === "win32" ? "java.exe" : "java")] : []),
    "java",
  ];
  for (const cmd of candidates) {
    try {
      const res = spawnSync(cmd, ["-version"], {
        timeout: 2_000,
        encoding: "utf8",
        windowsHide: true,
        env,
      });
      if (res.status === 0) return true;
    } catch {
      // try next candidate
    }
  }
  return false;
}

export function buildEngineInstallPlan(input: {
  id: RouterCatalogId;
  entry: RouterCatalogEntry;
  snapshot: RouterSnapshot;
  home: string;
  reason: string;
  env?: NodeJS.ProcessEnv;
  hasActiveSessions?: boolean;
  javaAvailable?: boolean;
  downloadBytes?: number | null;
  sourceOverride?: string;
  versionOverride?: string | null;
}): EngineInstallPlan {
  const env = input.env ?? process.env;
  const installLocation = join(input.home, "routers", input.id);
  const artifact = input.entry.artifact;
  const source =
    input.sourceOverride ??
    artifact?.url ??
    (input.id === "tracemaker"
      ? env["FABDESK_TRACEMAKER_MANIFEST_URL"]?.trim() || "tracemaker-latest release manifest"
      : input.entry.homepage);
  const version = input.versionOverride ?? input.entry.version ?? input.snapshot.version ?? null;
  const downloadBytes = input.downloadBytes ?? artifact?.bytes ?? null;

  const items: EnginePlanItem[] = [
    {
      id: input.id,
      displayName: input.entry.displayName,
      version,
      source,
      downloadBytes,
      installLocation,
      license: input.entry.license,
      required: true,
      alreadyInstalled: input.snapshot.ready,
    },
  ];

  let needsJava = false;
  if (input.id === "freerouting") {
    const javaOk = input.javaAvailable ?? isJavaRuntimeAvailable(env);
    needsJava = !javaOk;
    if (needsJava) {
      items.push({
        id: "java",
        displayName: "Java Runtime (Temurin JRE 21)",
        version: "21",
        source: "Adoptium Temurin JRE 21 (managed engine pack)",
        downloadBytes: null,
        installLocation: join(input.home, "engines", "java"),
        license: "GPL-2.0-with-classpath-exception",
        required: true,
        alreadyInstalled: false,
      });
    }
  }

  const restartImpact: EngineRestartImpact =
    input.id === "freerouting"
      ? input.hasActiveSessions
        ? "bridge_restart_deferred"
        : "bridge_restart_when_idle"
      : "none";

  const knownSizes = items
    .filter((item) => !item.alreadyInstalled && item.downloadBytes !== null)
    .map((item) => item.downloadBytes as number);
  const totalDownloadBytes =
    knownSizes.length > 0 &&
    items.filter((item) => !item.alreadyInstalled).every((item) => item.downloadBytes !== null)
      ? knownSizes.reduce((sum, n) => sum + n, 0)
      : null;

  const manualCommand =
    input.id === "freerouting" && needsJava
      ? "fabdesk-core engine install freerouting --with-java"
      : `fabdesk-core engine install ${input.id}`;

  const planBody = {
    engine: input.id,
    items,
    totalDownloadBytes,
    installLocation,
    restartImpact,
  };
  const planDigest = computePlanDigest(planBody);

  return {
    ...planBody,
    reason: input.reason,
    manualCommand,
    planDigest,
  };
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return "size reported at download";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export function formatEngineApprovalPrompt(plan: EngineInstallPlan): string {
  const itemLines = plan.items.map((item) => {
    const ver = item.version ? ` v${item.version}` : "";
    const status = item.alreadyInstalled ? " [already installed]" : "";
    return `- ${item.displayName}${ver} (${formatBytes(item.downloadBytes)}) from ${item.source}${status}`;
  });
  const restartText =
    plan.restartImpact === "bridge_restart_deferred"
      ? "PCB bridge restart will be deferred until active KiCad sessions close."
      : plan.restartImpact === "bridge_restart_when_idle"
        ? "PCB bridge will restart when idle to pick up the new engine."
        : "No bridge restart required.";
  return [
    `Install optional engineering engine: ${plan.engine}`,
    `Reason: ${plan.reason}`,
    `Packages:`,
    ...itemLines,
    `Install location: ${plan.installLocation}`,
    `Restart impact: ${restartText}`,
    `Plan digest: ${plan.planDigest}`,
    `Approve downloading and installing these exact packages?`,
  ].join("\n");
}

type StoredGrant = {
  source: EngineConsentSource;
  issuedAt: number;
  used: boolean;
};

/**
 * In-memory server-side consent store bound to `(sessionId, planDigest)`.
 * Grants are single-use and cannot be forged from tool arguments.
 */
export class EngineConsentManager {
  private readonly grants = new Map<string, Map<string, StoredGrant>>();
  private readonly declines = new Map<string, Set<string>>();

  issueGrant(sessionId: string, planDigest: string, source: EngineConsentSource): void {
    let sessionGrants = this.grants.get(sessionId);
    if (!sessionGrants) {
      sessionGrants = new Map();
      this.grants.set(sessionId, sessionGrants);
    }
    sessionGrants.set(planDigest, { source, issuedAt: Date.now(), used: false });
    this.declines.get(sessionId)?.delete(planDigest);
  }

  consumeGrant(sessionId: string, planDigest: string): EngineConsentConsumeResult {
    const sessionGrants = this.grants.get(sessionId);
    const exact = sessionGrants?.get(planDigest);
    if (exact) {
      if (exact.used) {
        return {
          ok: false,
          code: "consent_replay_rejected",
          message: `Installation consent for plan ${planDigest} was already used. Request fresh approval before installing again.`,
        };
      }
      exact.used = true;
      return { ok: true, source: exact.source };
    }
    if (sessionGrants && [...sessionGrants.values()].some((g) => !g.used)) {
      return {
        ok: false,
        code: "plan_changed_reapproval_required",
        message: `Installation plan changed (expected digest ${planDigest}). Previous approval does not cover this plan; fresh approval is required.`,
      };
    }
    return {
      ok: false,
      code: "consent_required",
      message: `Trusted user approval is required before downloading or installing ${planDigest}.`,
    };
  }

  recordDecline(sessionId: string, planDigest: string): void {
    let set = this.declines.get(sessionId);
    if (!set) {
      set = new Set();
      this.declines.set(sessionId, set);
    }
    set.add(planDigest);
  }

  isDeclined(sessionId: string, planDigest: string): boolean {
    return this.declines.get(sessionId)?.has(planDigest) === true;
  }

  clearSession(sessionId: string): void {
    this.grants.delete(sessionId);
    this.declines.delete(sessionId);
  }
}

/** Shared process-scoped consent store (still keyed by `sessionId` + `planDigest`). */
const defaultConsentManager = new EngineConsentManager();

export function sharedEngineConsentManager(): EngineConsentManager {
  return defaultConsentManager;
}
