/**
 * Progressive `VerificationEvidence` store.
 *
 * Records revision-bound verification results in an external workspace directory with:
 * - Stage 1: Whole-project revision freshness (`revision === currentRevision.revisionId`).
 * - Stage 2: Coarse domain separation (`schematic` / `pcb` / `rules` / `libraries`),
 *   keeping the original measurement revision and stating how applicability was established.
 * - Full recomputation remains the release reference whenever `requireFullMatch: true`.
 */
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { DesignRevision } from "@fabdesk/board-diff";
import { resolveExternalWorkspaceDir } from "./access-policy";
import { readJsonOrNull, writeAtomic } from "./fs";

export type VerificationDomain = "schematic" | "pcb" | "rules" | "libraries";

export type DomainRevisions = Record<VerificationDomain, string>;

export type VerificationEvidence<TFindings = unknown> = {
  schema: 1;
  checkId: string;
  checkVersion: string;
  engineVersion: string;
  options: Record<string, unknown>;
  rulesHash?: string;
  waivers: string[];
  /** Whole-project DesignRevision ID when this check actually ran. */
  revision: string;
  domainRevisions: DomainRevisions;
  /** Which domains this check depends on for Stage 2 coarse reuse. */
  dependencyCoverage: VerificationDomain[];
  artifactHashes: Record<string, string>;
  status: "unverified" | "passed" | "blocked" | "inapplicable" | "error";
  findings: TFindings;
  recordedAt: string;
};

export type EvidenceLookupResult<TFindings = unknown> =
  | {
      fresh: true;
      reuseBasis: "exact_revision" | "coarse_domain_match";
      originalRevision: string;
      reusedForRevision: string;
      evidence: VerificationEvidence<TFindings>;
    }
  | {
      fresh: false;
      reason:
        | "missing"
        | "stale_revision"
        | "stale_domain"
        | "options_mismatch"
        | "engine_mismatch"
        | "waivers_mismatch";
      staleDomains?: VerificationDomain[];
      previous?: VerificationEvidence<TFindings>;
    };

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** Compute coarse per-domain hashes from a `DesignRevision`. */
export function computeDomainRevisions(rev: DesignRevision): DomainRevisions {
  const byDomain: Record<VerificationDomain, string[]> = {
    schematic: [],
    pcb: [],
    rules: [],
    libraries: [],
  };

  for (const f of rev.sourceFiles) {
    const entry = `${f.path}\0${f.sha256}`;
    if (f.kind === "schematic" || f.kind === "netlist") byDomain.schematic.push(entry);
    else if (f.kind === "pcb") byDomain.pcb.push(entry);
    else if (f.kind === "dru" || f.kind === "project") byDomain.rules.push(entry);
    else if (f.kind === "library" || f.kind === "lib-table") byDomain.libraries.push(entry);
  }

  return {
    schematic: sha256(byDomain.schematic.sort().join("\n")),
    pcb: sha256(byDomain.pcb.sort().join("\n")),
    rules: sha256(byDomain.rules.sort().join("\n")),
    libraries: sha256(byDomain.libraries.sort().join("\n")),
  };
}

function evidenceDir(projectDir: string, workspaceDir?: string): string {
  return join(workspaceDir ?? resolveExternalWorkspaceDir(projectDir), "evidence");
}

function evidenceFile(projectDir: string, checkId: string, workspaceDir?: string): string {
  const safe = checkId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(evidenceDir(projectDir, workspaceDir), `${safe}.json`);
}

/** Persist a `VerificationEvidence` record in the external workspace. */
export async function recordVerificationEvidence<TFindings>(
  projectDir: string,
  evidence: VerificationEvidence<TFindings>,
  workspaceDir?: string,
): Promise<string> {
  const path = evidenceFile(projectDir, evidence.checkId, workspaceDir);
  await writeAtomic(path, JSON.stringify(evidence, null, 2));
  return path;
}

/**
 * Look up stored `VerificationEvidence` and evaluate freshness against `currentRevision`.
 * Set `allowDomainReuse: true` for Stage 2 coarse domain separation (e.g., ERC survives PCB-only edit).
 * Leave `allowDomainReuse: false` (default) for strict whole-project release checks.
 */
export async function lookupVerificationEvidence<TFindings = unknown>(opts: {
  projectDir: string;
  workspaceDir?: string;
  checkId: string;
  checkVersion: string;
  engineVersion: string;
  options: Record<string, unknown>;
  waivers?: string[];
  currentRevision: DesignRevision;
  allowDomainReuse?: boolean;
}): Promise<EvidenceLookupResult<TFindings>> {
  const path = evidenceFile(opts.projectDir, opts.checkId, opts.workspaceDir);
  const stored = await readJsonOrNull<VerificationEvidence<TFindings>>(path);
  if (!stored) return { fresh: false, reason: "missing" };

  if (stored.checkVersion !== opts.checkVersion || stored.engineVersion !== opts.engineVersion) {
    return { fresh: false, reason: "engine_mismatch", previous: stored };
  }
  if (canonicalJson(stored.options) !== canonicalJson(opts.options)) {
    return { fresh: false, reason: "options_mismatch", previous: stored };
  }
  const curWaivers = [...(opts.waivers ?? [])].sort();
  const prevWaivers = [...(stored.waivers ?? [])].sort();
  if (canonicalJson(curWaivers) !== canonicalJson(prevWaivers)) {
    return { fresh: false, reason: "waivers_mismatch", previous: stored };
  }

  // Stage 1: Exact whole-project revision match
  if (stored.revision === opts.currentRevision.revisionId) {
    return {
      fresh: true,
      reuseBasis: "exact_revision",
      originalRevision: stored.revision,
      reusedForRevision: opts.currentRevision.revisionId,
      evidence: stored,
    };
  }

  // Stage 2: Coarse domain separation (only when explicitly opted in and dependencyCoverage is non-empty)
  if (opts.allowDomainReuse && stored.dependencyCoverage.length > 0) {
    const currentDomains = computeDomainRevisions(opts.currentRevision);
    const staleDomains = stored.dependencyCoverage.filter(
      (domain) => stored.domainRevisions[domain] !== currentDomains[domain],
    );
    if (staleDomains.length === 0) {
      return {
        fresh: true,
        reuseBasis: "coarse_domain_match",
        originalRevision: stored.revision,
        reusedForRevision: opts.currentRevision.revisionId,
        evidence: stored,
      };
    }
    return {
      fresh: false,
      reason: "stale_domain",
      staleDomains,
      previous: stored,
    };
  }

  return { fresh: false, reason: "stale_revision", previous: stored };
}

/** List all stored verification evidence records for a project. */
export async function listVerificationEvidence(
  projectDir: string,
  workspaceDir?: string,
): Promise<VerificationEvidence[]> {
  const dir = evidenceDir(projectDir, workspaceDir);
  const entries = await readdir(dir).catch(() => []);
  const out: VerificationEvidence[] = [];
  for (const name of entries.sort()) {
    if (!name.endsWith(".json")) continue;
    const rec = await readJsonOrNull<VerificationEvidence>(join(dir, name));
    if (rec && rec.schema === 1) out.push(rec);
  }
  return out;
}
