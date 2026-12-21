import { publicationInProgress } from "../publication-visibility";
import { snapshotProjectDependencies, assertProjectDependencies, type ProjectDependencies } from "../project-dependencies";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm, readFile } from "node:fs/promises";
/** Verify toolset: ERC and the release gate (kicad-automation semantics). */
import { z } from "zod/v4";
import { assertEditAccess } from "../access-policy";
import { evaluateReadiness } from "../readiness";
import { PROJECT_FILES, jailPath, readJsonOrNull, writeJson } from "../fs";
import { ToolError, defineTool } from "../registry";
import type { DrcReport, ErcReport } from "../services";
import { describeViolation } from "./core";
import {
  inspectSavedHierarchy,
  ok,
  p,
  requireKicad,
  requireSchematic,
  writeReport,
} from "./common";

export const verify_erc = defineTool({
  name: "verify_erc",
  toolset: "verify",
  title: "Run KiCad ERC",
  description:
    "Run packaged kicad-cli electrical rule check on the complete saved schematic hierarchy, bind it to the aggregate revision of every referenced native sheet, write qualified evidence to reports/erc.json, and return counts and violations.",
  inputSchema: {
    severity: z.enum(["all", "error"]).default("all"),
    limit: z.number().int().min(1).max(200).default(30),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
    idempotentHint: true,
  },
  longRunning: true,
  handler: async ({ severity, limit }, ctx) => {
    const project = ctx.requireProject();
    const dependencies = await snapshotProjectDependencies(project.dir);
    const cli = await requireKicad(ctx);
    const schematic = await requireSchematic(project);
    const outFile = await jailPath(project.dir, "reports/erc.json");
    const checkedHierarchy = await inspectSavedHierarchy(ctx, project, cli);
    // A hierarchy with no placed symbols gives kicad-cli nothing to check, so its ERC is
    // vacuously clean. Report it as not applicable (same shape as an incomplete hierarchy)
    // instead of a measured pass. See issue #64.
    const noSymbols = checkedHierarchy.complete && checkedHierarchy.counts.components === 0;
    if (!checkedHierarchy.complete || noSymbols) {
      const failed = {
        violations: [],
        counts: { errors: 1, warnings: 0 },
        measurement: {
          evidenceLevel: "missing" as const,
          source: "packaged-kicad-cli" as const,
          scope: "complete saved hierarchy" as const,
          applicability: false,
          ...(noSymbols ? { reason: "no-schematic-symbols" as const } : {}),
          checkedRevision: checkedHierarchy.aggregateRevision,
          currentRevision: checkedHierarchy.aggregateRevision,
          revisionStable: true,
          capturedAt: new Date().toISOString(),
          hierarchy: checkedHierarchy,
          kicadCli: { path: cli.path, version: cli.version },
        },
      };
      await writeJson(outFile, failed);
      return {
        text: noSymbols
          ? `Saved-file ERC not applicable: the saved schematic hierarchy has no placed symbols (${checkedHierarchy.sheets.length} sheet(s), 0 components), so there is nothing to check. Place the design's symbols before running ERC.`
          : `Saved-file ERC not applicable: native schematic hierarchy is incomplete (${checkedHierarchy.issues.map((issue) => `${issue.kind}: ${issue.path}`).join(", ")}).`,
        json: failed,
        isError: true,
      };
    }
    ctx.progress(0.3, "measuring saved-file ERC with packaged kicad-cli");
    // The native CLI writes before we can verify the hierarchy and dependency hashes.
    const scratch = await mkdtemp(join(tmpdir(), "fabdesk-erc-"));
    let report: ErcReport;
    try {
      report = await ctx.services.kicad.runErc(cli, {
        schematic, outFile: join(scratch, "erc.json"), severity, signal: ctx.signal,
      });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    const currentHierarchy = await inspectSavedHierarchy(ctx, project, cli);
    const checkedRevision = checkedHierarchy.aggregateRevision;
    const currentRevision = currentHierarchy.aggregateRevision;
    await assertProjectDependencies(project.dir, dependencies);
    const result = {
      ...report,
      projectDependencies: dependencies,
      measurement: {
        evidenceLevel: "measured" as const,
        source: "packaged-kicad-cli" as const,
        scope: "complete saved hierarchy" as const,
        applicability: checkedHierarchy.complete,
        checkedRevision,
        currentRevision,
        revisionStable: checkedRevision === currentRevision,
        capturedAt: new Date().toISOString(),
        kicadCli: { path: cli.path, version: cli.version },
        hierarchy: {
          rootFile: checkedHierarchy.rootFile,
          counts: checkedHierarchy.counts,
          referencedSheetCount: checkedHierarchy.sheets.length,
          complete: checkedHierarchy.complete,
          referencedFiles: checkedHierarchy.referencedFiles,
          orphanFiles: checkedHierarchy.orphanFiles,
          // Lets readers such as the order gate recompute the aggregate revision from current bytes.
          sheets: checkedHierarchy.sheets.map(({ hierarchyPath, nativePath, identity }) => ({
            hierarchyPath,
            nativePath,
            identity,
          })),
        },
      },
    };
    ctx.signal.throwIfAborted();
    await jailPath(project.dir, "reports/erc.json");
    await writeJson(outFile, result);
    ctx.progress(1, "done");
    const lines = [
      `Complete saved-hierarchy ERC measured by packaged kicad-cli ${cli.version} for aggregate revision ${checkedRevision} across ${checkedHierarchy.sheets.length} referenced sheet(s): ${report.counts.errors} errors, ${report.counts.warnings} warnings${checkedRevision === currentRevision ? "" : " (STALE: a referenced schematic changed during measurement)"}`,
    ];
    const shownViolations = report.violations.slice(0, limit);
    const truncatedViolations = Math.max(0, report.violations.length - shownViolations.length);
    for (const v of shownViolations) lines.push(`- ${describeViolation(v)}`);
    if (truncatedViolations > 0)
      lines.push(`... (${truncatedViolations} more violations in reports/erc.json)`);
    return {
      text: lines.join("\n"),
      json: {
        counts: report.counts,
        reportPath: "reports/erc.json",
        violations: shownViolations,
        truncatedViolations,
        measurement: result.measurement,
      },
      isError: false,
    };
  },
});

export const verify_gate = defineTool({
  name: "verify_gate",
  toolset: "verify",
  title: "Release gate",
  description:
    "Evaluate the release gate over saved-file reports/drc.json and packaged-kicad-cli reports/erc.json evidence. The result includes pass status, failure reasons, and warning signatures. acceptWarnings adds current warning signatures to fabdesk.json allowedDrcWarnings.",
  inputSchema: {
    acceptWarnings: z
      .boolean()
      .default(false)
      .describe("Add the current new warning signatures to the allowed baseline"),
    requireErc: z.boolean().default(false).describe("Fail when no ERC report exists"),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
    idempotentHint: true,
  },
  handler: async ({ acceptWarnings, requireErc }, ctx) => {
    const project = ctx.requireProject();
    if (await publicationInProgress(project.dir)) throw new ToolError("A handoff publication is in progress; retry the gate after publication completes", "precondition");
    const drc = await readJsonOrNull<
      DrcReport & { projectDependencies?: ProjectDependencies; pcbRevision?: { sha256?: string }; schematicHierarchy?: { aggregateRevision?: string } }
    >(p(project, PROJECT_FILES.reports, "drc.json"));
    if (!drc) throw new ToolError("reports/drc.json missing", "precondition");
    const erc = await readJsonOrNull<
      ErcReport & { projectDependencies?: ProjectDependencies; measurement?: { checkedRevision?: string; scope?: string; evidenceLevel?: string; revisionStable?: boolean } }
    >(p(project, PROJECT_FILES.reports, "erc.json"));
    if (!erc && requireErc) throw new ToolError("reports/erc.json missing", "precondition");
    const hierarchyClaimed =
      erc?.measurement?.scope === "complete saved hierarchy" ||
      typeof drc.schematicHierarchy?.aggregateRevision === "string";
    const currentHierarchy = hierarchyClaimed ? await inspectSavedHierarchy(ctx, project) : null;
    const checkedPcb = drc.pcbRevision?.sha256;
    const pcbBytes = await readFile(p(project, PROJECT_FILES.boardPcb)).catch(() => null);
    const currentPcb = pcbBytes ? createHash("sha256").update(pcbBytes).digest("hex") : null;
    const currentDependencies = await snapshotProjectDependencies(project.dir);
    const staleEvidence = [
      ...(!drc.projectDependencies || erc && !erc.projectDependencies ? ["dependency freshness is unverified: reports have no measured dependency snapshot; rerun verify_drc / verify_erc"] : []),
      ...(currentDependencies.unresolved.length ? ["dependency freshness is unverified: resolve the reported library/model inputs before baselining warnings"] : []),
      ...([drc.projectDependencies, erc?.projectDependencies].some(d => d && d.revision !== currentDependencies.revision) ? ["project rules, library or model dependencies changed; rerun saved-file checks"] : []),
      ...(!checkedPcb || !/^[a-f0-9]{64}$/.test(checkedPcb)
        ? ["saved-file DRC evidence is unverified: missing or unsupported PCB revision; run verify_drc"]
        : currentPcb !== checkedPcb ? ["saved-file DRC evidence is stale relative to the current saved PCB; run verify_drc"] : []),
      ...(erc && (erc.measurement?.evidenceLevel !== "measured" || erc.measurement.scope !== "complete saved hierarchy" || !erc.measurement.checkedRevision || erc.measurement.revisionStable !== true)
        ? ["saved-file ERC evidence is unverified: run verify_erc on the complete saved hierarchy"] : []),
      ...(hierarchyClaimed && !currentHierarchy ? ["saved schematic hierarchy freshness is unverified"] : []),
      ...(erc?.measurement?.checkedRevision &&
      currentHierarchy &&
      erc.measurement.checkedRevision !== currentHierarchy.aggregateRevision
        ? ["saved-file ERC evidence is stale relative to the current aggregate schematic revision"]
        : []),
      ...(drc.schematicHierarchy?.aggregateRevision &&
      currentHierarchy &&
      drc.schematicHierarchy.aggregateRevision !== currentHierarchy.aggregateRevision
        ? [
            "schematic/PCB parity evidence is stale relative to the current aggregate schematic revision",
          ]
        : []),
      ...(currentHierarchy && !currentHierarchy.complete
        ? ["current saved schematic hierarchy is incomplete"]
        : []),
      ...(currentHierarchy?.complete && currentHierarchy.counts.components === 0
        ? ["current saved schematic hierarchy has no placed symbols; ERC had nothing to check"]
        : []),
    ];
    const dependencyFreshness = drc.projectDependencies && (!erc || erc.projectDependencies) && !currentDependencies.unresolved.length && [drc.projectDependencies, ...(erc ? [erc.projectDependencies] : [])].every(snapshot => snapshot?.revision === currentDependencies.revision) ? "current" : "unverified";
    let allowed = project.manifest().allowedDrcWarnings;
    let gate = ctx.services.kicad.gate(drc, erc ?? undefined, allowed);
    if (acceptWarnings) assertEditAccess(ctx, "baseline DRC warnings");
    let baselined: string[] = [];
    if (acceptWarnings && staleEvidence.length === 0 && gate.newWarningSignatures.length) {
      baselined = gate.newWarningSignatures;
      allowed = [...new Set([...allowed, ...baselined])];
      await project.updateManifest({ allowedDrcWarnings: allowed });
      gate = ctx.services.kicad.gate(drc, erc ?? undefined, allowed);
    }
    if (staleEvidence.length)
      gate = {
        ...gate,
        pass: false,
        reasons: [...gate.reasons, ...staleEvidence],
      };
    await writeJson(p(project, PROJECT_FILES.reports, "gate.json"), {
      at: new Date().toISOString(),
      ...gate,
      allowedDrcWarnings: allowed,
      dependencyFreshness,
    });
    const text = [
      `Gate: ${gate.pass ? "PASS" : "FAIL"}`,
      dependencyFreshness === "current" ? "Measured rule/library/model file dependencies match their saved check snapshots; component loading and fit remain separate evidence." : "Dependency freshness is unverified; regenerate checks before baselining warnings.",
      ...gate.reasons.map((r) => `- ${r}`),
      ...(gate.newWarningSignatures.length
        ? [
            `New warning signatures (${gate.newWarningSignatures.length}):`,
            ...gate.newWarningSignatures.slice(0, 30).map((s) => `  ${s}`),
          ]
        : []),
      ...(baselined.length
        ? [`Baselined ${baselined.length} warning signature(s) in fabdesk.json.`]
        : []),
      ...(erc ? [] : ["(no saved-file ERC report)"]),
    ].join("\n");
    const readiness = evaluateReadiness({
      currentRevision: {
        pcbSha256: currentPcb,
        schematicRevision: currentHierarchy?.aggregateRevision ?? null,
        dependenciesRevision: currentDependencies.revision,
        unresolvedDependencies: currentDependencies.unresolved,
        hasPcb: currentPcb !== null,
        hasSchematic: Boolean(currentHierarchy || erc || hierarchyClaimed),
      },
      drc: {
        counts: {
          errors: drc.counts.errors,
          warnings: drc.counts.warnings,
          unconnected: drc.counts.unconnected,
          parity: drc.schematicParity?.length ?? 0,
        },
        pcbSha256: checkedPcb ?? null,
        schematicRevision: drc.schematicHierarchy?.aggregateRevision ?? null,
        schematicParityChecked: Boolean(drc.schematicHierarchy?.aggregateRevision),
        dependenciesRevision: drc.projectDependencies?.revision ?? null,
        newWarningSignatures: gate.newWarningSignatures,
      },
      erc: erc
        ? {
            counts: erc.counts,
            checkedRevision: erc.measurement?.checkedRevision ?? null,
            revisionStable: erc.measurement?.revisionStable === true,
            dependenciesRevision: erc.projectDependencies?.revision ?? null,
          }
        : null,
      requireErc,
    });
    return { text, json: { ...gate, baselined, ercChecked: Boolean(erc), dependencyFreshness, readiness }, isError: !gate.pass };
  },
});

export const verifyTools = [verify_erc, verify_gate];
