import { loadIntent } from "./v2/intent";
/**
 * Pure, side-effect-free readiness evaluator shared by `board_check`, `board_export`,
 * `verify_gate`, and `--mode review`.
 *
 * Three-state verdict:
 * - `blocked`: known current blockers on the checked revision.
 * - `unverified`: no current blockers, but required checks are missing, stale, or incomplete.
 * - `passed`: all stated required checks passed on the exact current revision.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { snapshotProjectDependencies } from "./project-dependencies";
import { savedHierarchyRevision, type SavedSheetRef } from "./tools/project-status-evidence";
import { readJsonOrNull, PROJECT_FILES } from "./fs";

export type ReadinessState = "blocked" | "unverified" | "passed";
export type CheckStatus = "passed" | "blocked" | "stale" | "missing" | "inapplicable";

export type ReadinessFinding = {
  check: "drc" | "parity" | "erc" | "dependencies" | "intent";
  code: string;
  detail: string;
  count?: number;
};

export type ReadinessCheckGap = {
  check: "drc" | "parity" | "erc" | "dependencies" | "intent";
  status: "missing" | "stale" | "inapplicable";
  reason: string;
};

export type DrcEvidenceInput = {
  counts: {
    errors: number;
    warnings: number;
    unconnected: number;
    parity?: number;
  };
  pcbSha256?: string | null;
  schematicRevision?: string | null;
  schematicParityChecked?: boolean;
  dependenciesRevision?: string | null;
  newWarningSignatures?: string[];
};

export type ErcEvidenceInput = {
  counts: {
    errors: number;
    warnings: number;
  };
  applicable?: boolean;
  checkedRevision?: string | null;
  revisionStable?: boolean;
  hierarchyComplete?: boolean;
  components?: number;
  dependenciesRevision?: string | null;
};

export type ReadinessInput = {
  currentRevision: {
    pcbSha256?: string | null;
    schematicRevision?: string | null;
    dependenciesRevision?: string | null;
    unresolvedDependencies?: string[];
    hasSchematic: boolean;
    hasPcb: boolean;
  };
  drc?: DrcEvidenceInput | null;
  erc?: ErcEvidenceInput | null;
  electricalRules?: ReadinessState | "stale";
  requireErc?: boolean;
  requireParity?: boolean;
};

export type ReadinessVerdict = {
  schema: 1;
  verdict: ReadinessState;
  checkedRevision: {
    pcbSha256?: string;
    schematicRevision?: string;
    dependenciesRevision?: string;
  };
  checks: {
    drc: CheckStatus;
    parity: CheckStatus;
    erc: CheckStatus;
  };
  blockers: ReadinessFinding[];
  missingOrStaleChecks: ReadinessCheckGap[];
  inapplicableChecks: ReadinessCheckGap[];
  summary: string;
};

const SHA256_RE = /^[a-f0-9]{64}$/i;

/** Pure readiness evaluation: never writes files, never baselines warnings. */
export function evaluateReadiness(input: ReadinessInput): ReadinessVerdict {
  const { currentRevision, drc, erc } = input;
  const requireParity =
    input.requireParity ?? (currentRevision.hasSchematic && currentRevision.hasPcb);
  const requireErc = input.requireErc ?? currentRevision.hasSchematic;

  const blockers: ReadinessFinding[] = [];
  const missingOrStaleChecks: ReadinessCheckGap[] = [];
  const inapplicableChecks: ReadinessCheckGap[] = [];

  // 1. Dependency freshness check (when dependency revision is supplied)
  if (currentRevision.unresolvedDependencies && currentRevision.unresolvedDependencies.length > 0) {
    missingOrStaleChecks.push({
      check: "dependencies",
      status: "missing",
      reason: `Unresolved project dependencies (${currentRevision.unresolvedDependencies.length}). Check these paths or library references: ${currentRevision.unresolvedDependencies.slice(0, 10).join(", ")}${currentRevision.unresolvedDependencies.length > 10 ? " …" : ""}.`,
    });
  }

  if (
    currentRevision.dependenciesRevision &&
    ((drc && !drc.dependenciesRevision) || (erc && !erc.dependenciesRevision))
  )
    missingOrStaleChecks.push({
      check: "dependencies",
      status: "missing",
      reason: "Missing measured dependency revision.",
    });
  // 2. DRC check
  let drcStatus: CheckStatus;
  if (!currentRevision.hasPcb) {
    drcStatus = "inapplicable";
    inapplicableChecks.push({
      check: "drc",
      status: "inapplicable",
      reason: "No PCB file is present.",
    });
  } else if (!drc) {
    drcStatus = "missing";
    missingOrStaleChecks.push({
      check: "drc",
      status: "missing",
      reason: "No saved-file DRC evidence is present for the current PCB.",
    });
  } else {
    const pcbHashValid = Boolean(drc.pcbSha256 && SHA256_RE.test(drc.pcbSha256));
    const pcbMatches =
      pcbHashValid && (!currentRevision.pcbSha256 || drc.pcbSha256 === currentRevision.pcbSha256);
    const depMatches =
      !currentRevision.dependenciesRevision ||
      !drc.dependenciesRevision ||
      drc.dependenciesRevision === currentRevision.dependenciesRevision;

    if (!pcbHashValid || !pcbMatches || !depMatches) {
      drcStatus = "stale";
      missingOrStaleChecks.push({
        check: "drc",
        status: "stale",
        reason: !pcbHashValid
          ? "DRC evidence is missing a valid PCB SHA-256 revision."
          : !pcbMatches
            ? "DRC evidence is stale relative to the current saved PCB."
            : "DRC evidence is stale relative to current project rules/libraries.",
      });
    } else {
      let drcBlocked = false;
      if (drc.counts.errors > 0) {
        drcBlocked = true;
        blockers.push({
          check: "drc",
          code: "drc_errors",
          detail: `${drc.counts.errors} DRC error(s)`,
          count: drc.counts.errors,
        });
      }
      if (drc.counts.unconnected > 0) {
        drcBlocked = true;
        blockers.push({
          check: "drc",
          code: "unconnected_items",
          detail: `${drc.counts.unconnected} unconnected item(s) / open(s)`,
          count: drc.counts.unconnected,
        });
      }
      if (drc.newWarningSignatures && drc.newWarningSignatures.length > 0) {
        drcBlocked = true;
        blockers.push({
          check: "drc",
          code: "new_drc_warnings",
          detail: `${drc.newWarningSignatures.length} unreviewed DRC warning(s)`,
          count: drc.newWarningSignatures.length,
        });
      }
      drcStatus = drcBlocked ? "blocked" : "passed";
    }
  }

  // 3. Schematic-to-PCB parity check
  let parityStatus: CheckStatus;
  if (!currentRevision.hasSchematic || !currentRevision.hasPcb) {
    parityStatus = "inapplicable";
    inapplicableChecks.push({
      check: "parity",
      status: "inapplicable",
      reason: !currentRevision.hasSchematic
        ? "No schematic is present; schematic-to-PCB parity is inapplicable/unverified."
        : "No PCB is present; schematic-to-PCB parity is inapplicable.",
    });
  } else if (!drc || drc.schematicParityChecked === false) {
    parityStatus = "missing";
    if (requireParity) {
      missingOrStaleChecks.push({
        check: "parity",
        status: "missing",
        reason: "Schematic-to-PCB parity has not been checked on the current revision.",
      });
    }
  } else if (drcStatus === "stale") {
    parityStatus = "stale";
    if (requireParity) {
      missingOrStaleChecks.push({
        check: "parity",
        status: "stale",
        reason: "Schematic-to-PCB parity is stale relative to the current PCB.",
      });
    }
  } else if (
    currentRevision.schematicRevision &&
    drc.schematicRevision !== currentRevision.schematicRevision
  ) {
    parityStatus = "stale";
    if (requireParity) {
      missingOrStaleChecks.push({
        check: "parity",
        status: "stale",
        reason: "Schematic-to-PCB parity is stale relative to the current schematic hierarchy.",
      });
    }
  } else {
    const parityCount = drc.counts.parity ?? 0;
    if (parityCount > 0) {
      parityStatus = "blocked";
      blockers.push({
        check: "parity",
        code: "schematic_parity",
        detail: `${parityCount} schematic-to-PCB parity finding(s)`,
        count: parityCount,
      });
    } else {
      parityStatus = "passed";
    }
  }

  // 4. ERC check
  let ercStatus: CheckStatus;
  if (!currentRevision.hasSchematic) {
    ercStatus = "inapplicable";
    inapplicableChecks.push({
      check: "erc",
      status: "inapplicable",
      reason: "No schematic is present; ERC is inapplicable.",
    });
  } else if (!erc) {
    ercStatus = "missing";
    if (requireErc) {
      missingOrStaleChecks.push({
        check: "erc",
        status: "missing",
        reason: "No saved-file ERC evidence is present for the current schematic.",
      });
    }
  } else if (erc.applicable === false || erc.hierarchyComplete === false || erc.components === 0) {
    ercStatus = "missing";
    if (requireErc) {
      missingOrStaleChecks.push({
        check: "erc",
        status: "missing",
        reason:
          erc.hierarchyComplete === false
            ? "Saved schematic hierarchy is incomplete."
            : erc.components === 0
              ? "Saved schematic has 0 placed components."
              : "ERC is not applicable on the current schematic.",
      });
    }
  } else {
    const schMatches =
      !currentRevision.schematicRevision ||
      (Boolean(erc.checkedRevision) && erc.checkedRevision === currentRevision.schematicRevision);
    const stable = erc.revisionStable === true;
    const depMatches =
      !currentRevision.dependenciesRevision ||
      !erc.dependenciesRevision ||
      erc.dependenciesRevision === currentRevision.dependenciesRevision;
    if (!schMatches || !stable || !depMatches) {
      ercStatus = "stale";
      if (requireErc) {
        missingOrStaleChecks.push({
          check: "erc",
          status: "stale",
          reason: !schMatches
            ? "ERC evidence is stale relative to the current schematic revision."
            : !stable
              ? "ERC measurement was not revision-stable."
              : "ERC evidence is stale relative to current project libraries.",
        });
      }
    } else if (erc.counts.errors > 0) {
      ercStatus = "blocked";
      blockers.push({
        check: "erc",
        code: "erc_errors",
        detail: `${erc.counts.errors} ERC error(s)`,
        count: erc.counts.errors,
      });
    } else {
      ercStatus = "passed";
    }
  }

  if (input.electricalRules === "stale" || input.electricalRules === "unverified")
    missingOrStaleChecks.push({
      check: "intent",
      status: input.electricalRules === "stale" ? "stale" : "missing",
      reason: "Electrical rules need verification against the current design.",
    });
  if (
    input.electricalRules === "blocked" &&
    drcStatus !== "stale" &&
    drcStatus !== "missing" &&
    parityStatus !== "stale"
  )
    blockers.push({
      check: "intent",
      code: "electrical_rules",
      detail: "Electrical requirements failed",
    });

  // Known current blockers take precedence over missing/stale checks; missing/stale checks are still listed separately.
  let verdict: ReadinessState;
  if (blockers.length > 0) {
    verdict = "blocked";
  } else if (missingOrStaleChecks.length > 0) {
    verdict = "unverified";
  } else if (!currentRevision.hasPcb && !currentRevision.hasSchematic) {
    verdict = "unverified";
  } else {
    verdict = "passed";
  }

  const summary =
    verdict === "blocked"
      ? `Readiness: BLOCKED (${blockers.map((b) => b.detail).join("; ")})${missingOrStaleChecks.length ? `; also ${missingOrStaleChecks.length} unverified check(s)` : ""}.`
      : verdict === "unverified"
        ? `Readiness: UNVERIFIED (${missingOrStaleChecks.map((g) => `${g.check}: ${g.status}`).join(", ")}).`
        : `Readiness: PASSED (applicable checks verified on current revision${inapplicableChecks.length ? `; inapplicable: ${inapplicableChecks.map((i) => i.check).join(", ")}` : ""}).`;

  return {
    schema: 1,
    verdict,
    checkedRevision: {
      ...(currentRevision.pcbSha256 ? { pcbSha256: currentRevision.pcbSha256 } : {}),
      ...(currentRevision.schematicRevision
        ? { schematicRevision: currentRevision.schematicRevision }
        : {}),
      ...(currentRevision.dependenciesRevision
        ? { dependenciesRevision: currentRevision.dependenciesRevision }
        : {}),
    },
    checks: {
      drc: drcStatus,
      parity: parityStatus,
      erc: ercStatus,
    },
    blockers,
    missingOrStaleChecks,
    inapplicableChecks,
    summary,
  };
}

/**
 * Pure helper to read saved reports (from `outputRoot/reports/`) and evaluate readiness
 * against the current on-disk board/schematic without writing anything.
 */
export async function evaluateSavedReadiness(opts: {
  sourceDir: string;
  outputRoot?: string;
  pcbPath?: string;
  schematicPath?: string;
  allowedWarnings?: string[];
  reportDir?: string;
  skipDrc?: boolean;
  skipErc?: boolean;
}): Promise<ReadinessVerdict> {
  const outputRoot = opts.outputRoot ?? opts.sourceDir;
  const pcbPath = opts.pcbPath ?? join(opts.sourceDir, PROJECT_FILES.boardPcb);
  const schPath = opts.schematicPath ?? join(opts.sourceDir, PROJECT_FILES.boardSch);

  const pcbBytes = await readFile(pcbPath).catch(() => null);
  const schBytes = await readFile(schPath).catch(() => null);
  const currentPcbSha = pcbBytes ? createHash("sha256").update(pcbBytes).digest("hex") : null;

  const intent = pcbBytes ? await loadIntent(opts.sourceDir,pcbPath) : null;
  const drcReport = await readJsonOrNull<{
    intent?: {sha256?:string};
    electricalRules?: {status?:ReadinessState};
    counts?: { errors?: number; warnings?: number; unconnected?: number; parity?: number };
    schematic_parity?: unknown[];
    schematicParity?: { severity: string; signature: string }[];
    violations?: { severity: string; signature: string }[];
    severity?: string;
    pcbRevision?: { sha256?: string };
    schematicHierarchy?: { aggregateRevision?: string };
    schematicParityChecked?: boolean;
    projectDependencies?: { revision?: string };
  }>(join(outputRoot, opts.reportDir ?? PROJECT_FILES.reports, "drc.json"));

  const ercReport = await readJsonOrNull<{
    counts?: { errors?: number; warnings?: number };
    measurement?: {
      applicability?: boolean;
      checkedRevision?: string;
      revisionStable?: boolean;
      hierarchy?: {
        sheets?: SavedSheetRef[];
        complete?: boolean;
        counts?: { components?: number };
      };
    };
    projectDependencies?: { revision?: string };
  }>(join(outputRoot, opts.reportDir ?? PROJECT_FILES.reports, "erc.json"));

  const deps = await snapshotProjectDependencies(opts.sourceDir);
  const sheets = ercReport?.measurement?.hierarchy?.sheets;
  const schRevision =
    sheets?.length &&
    sheets.some(
      (sheet) => sheet.nativePath === relative(opts.sourceDir, schPath).replaceAll("\\", "/"),
    )
      ? await savedHierarchyRevision(opts.sourceDir, sheets)
      : null;
  const unresolved = [...deps.unresolved];
  if (!pcbBytes) unresolved.push("missing PCB");
  if (
    schBytes &&
    ercReport &&
    (!ercReport.measurement?.revisionStable ||
      !ercReport.measurement?.hierarchy?.complete ||
      !ercReport.measurement?.hierarchy?.counts?.components)
  )
    unresolved.push("missing complete stable ERC measurement");
  if (
    drcReport &&
    (drcReport.counts?.errors === undefined ||
      drcReport.counts.unconnected === undefined ||
      drcReport.counts.warnings === undefined)
  )
    unresolved.push("incomplete DRC counts");
  if (schBytes && ercReport && ercReport.counts?.errors === undefined)
    unresolved.push("incomplete ERC counts");
  if (schBytes && !schRevision) unresolved.push("missing hierarchy snapshot");
  if (drcReport && !drcReport.projectDependencies?.revision)
    unresolved.push("DRC dependencies unavailable");
  if (schBytes && ercReport && !ercReport.projectDependencies?.revision)
    unresolved.push("ERC dependencies unavailable");
  if (drcReport?.severity === "error") unresolved.push("DRC warning checks omitted");
  const warnings = [...(drcReport?.violations ?? []), ...(drcReport?.schematicParity ?? [])].filter(
    (v) => v.severity === "warning",
  );
  if ((drcReport?.counts?.warnings ?? 0) > warnings.length)
    unresolved.push("warning details missing");
  const drcInput: DrcEvidenceInput | null =
    !opts.skipDrc && drcReport?.counts
      ? {
          counts: {
            errors: drcReport.counts.errors ?? 0,
            warnings: drcReport.counts.warnings ?? 0,
            unconnected: drcReport.counts.unconnected ?? 0,
            parity: Math.max(
              drcReport.counts.parity ?? 0,
              drcReport.schematicParity?.length ?? 0,
              drcReport.schematic_parity?.length ?? 0,
            ),
          },
          newWarningSignatures: warnings
            .map((v) => v.signature)
            .filter((sig) => !sig || !opts.allowedWarnings?.includes(sig)),
          ...(drcReport.pcbRevision?.sha256 ? { pcbSha256: drcReport.pcbRevision.sha256 } : {}),
          ...(drcReport.schematicHierarchy?.aggregateRevision
            ? { schematicRevision: drcReport.schematicHierarchy.aggregateRevision }
            : {}),
          ...(drcReport.schematicParityChecked !== undefined
            ? { schematicParityChecked: drcReport.schematicParityChecked }
            : {}),
          ...(drcReport.projectDependencies?.revision
            ? { dependenciesRevision: drcReport.projectDependencies.revision }
            : {}),
        }
      : null;

  const ercInput: ErcEvidenceInput | null =
    !opts.skipErc && ercReport?.counts
      ? {
          counts: {
            errors: ercReport.counts.errors ?? 0,
            warnings: ercReport.counts.warnings ?? 0,
          },
          ...(ercReport.measurement?.applicability !== undefined
            ? { applicable: ercReport.measurement.applicability }
            : {}),
          ...(ercReport.measurement?.checkedRevision
            ? { checkedRevision: ercReport.measurement.checkedRevision }
            : {}),
          ...(ercReport.measurement?.revisionStable !== undefined
            ? { revisionStable: ercReport.measurement.revisionStable }
            : {}),
          ...(ercReport.measurement?.hierarchy?.complete !== undefined
            ? { hierarchyComplete: ercReport.measurement.hierarchy.complete }
            : {}),
          ...(ercReport.measurement?.hierarchy?.counts?.components !== undefined
            ? { components: ercReport.measurement.hierarchy.counts.components }
            : {}),
          ...(ercReport.projectDependencies?.revision
            ? { dependenciesRevision: ercReport.projectDependencies.revision }
            : {}),
        }
      : null;

  return evaluateReadiness({
    currentRevision: {
      pcbSha256: currentPcbSha,
      schematicRevision: schRevision,
      dependenciesRevision: deps.revision,
      unresolvedDependencies: unresolved,
      hasPcb: pcbBytes !== null,
      hasSchematic: schBytes !== null,
    },
    ...(intent?.data.rules || drcReport?.electricalRules ? {
      electricalRules: !opts.skipDrc && intent && intent.sha256===drcReport?.intent?.sha256
        ? drcReport.electricalRules?.status ?? "unverified" : "stale",
    } : {}),
    drc: drcInput,
    erc: ercInput,
  });
}
