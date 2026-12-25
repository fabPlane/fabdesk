import { layoutReview, lintOptions } from "./layout-review";
import { verifyRequirements } from "./requirements";
import { captureDesignRevision } from "@fabdesk/board-diff";
import { loadIntent, reviewIntent } from "./intent";
import { electrical, readCam } from "./engineering";
import { compareDrc, changeSummary, prioritizeChanges } from "../drc-changes";
import { snapshotProjectDependencies, assertProjectDependencies } from "../project-dependencies";
import { verify_erc } from "../tools/verify";
/**
 * Fabdesk v2 unified verification tool: `board_check`.
 * Measures KiCad DRC (refilled zones + project severities + schematic parity) and saved-hierarchy ERC.
 * Normal electrical/DRC findings are design facts (`isError: false`); full reports live under `reports/`.
 */
import { drawing, inspectMating, matingLines } from "./mating-checks";
import { pinCheck, inspectPins, pinLines, pinScope } from "./pin-checks";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { z } from "zod/v4";
import { findBundledKicadCli, kicadVersionAtLeast, runKicadCli } from "@fabdesk/kicad";
import { legacyNetRefs, loadNetlist, locateProject, release, upgradeCopy } from "@fabdesk/board-workflow";
import { formatTooNew, replaceBoardFile } from "../board-adopt";
import { runDurable } from "../durable";
import { PROJECT_FILES, exists, jailPath, writeJson } from "../fs";
import { isolateReview, assertEditAccess, projectOutputRoot } from "../access-policy";
import {compareSchematicPcbParity,captureDesignRevisionFromDirectory} from "@fabdesk/board-diff";
import {computeDomainRevisions,lookupVerificationEvidence,recordVerificationEvidence} from "../verification-evidence";
import { evaluateSavedReadiness } from "../readiness";
import { defineTool, ToolError } from "../registry";
import { inspectSavedHierarchy, ok, p, requireKicad, runLiveDrc } from "../tools/common";
import { describeViolation } from "../tools/core";

async function copySiblingDesignFiles(sourceDir: string, targetDir: string, skipBoardName: string): Promise<void> {
  const skipDirs = new Set([".git", ".fabdesk", "node_modules", "reports", "renders", "exports", "releases"]);
  const walk = async (rel: string) => {
    const dir = rel ? join(sourceDir, rel) : sourceDir;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!rel && skipDirs.has(entry.name)) continue;
        await walk(rel ? join(rel, entry.name) : entry.name);
        continue;
      }
      if (!rel && entry.name === skipBoardName) continue;
      if (
        !/\.(kicad_pro|kicad_dru|kicad_sch|kicad_sym|kicad_mod)$/i.test(entry.name) &&
        entry.name !== "sym-lib-table" &&
        entry.name !== "fp-lib-table"
      )
        continue;
      const dest = rel ? join(targetDir, rel, entry.name) : join(targetDir, entry.name);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(join(dir, entry.name), dest);
    }
  };
  await walk("");
}

export const board_check = defineTool({
  name: "board_check",
  boardScoped: true,
  toolset: "core",
  title: "Run KiCad DRC, parity, and ERC",
  description:
    "Measure via drills by type, nominal rings and hole spacing (drillProfile sets limits), via processing and saved-board KiCad DRC (with refilled zones, project rule severities, unconnected items, and schematic parity) and/or saved-hierarchy ERC in one call. Use mating for drawing-based pad centers, long copper axes and a rigid pose fit. Use pinChecks for expected pin nets, named resistor paths and mechanical pad targets. Writes full JSON to reports/drc.json and reports/erc.json (alternate boards use reports/boards/<id>/) and returns bounded counts + top findings with isError=false. Pre-KiCad-10 numeric-net boards are checked automatically on a temporary upgraded copy without modifying disk (pass upgradePre10=true to upgrade in place).",
  inputSchema: {
    lint: lintOptions.optional().describe("Advisory escape, BGA fanout, placement score, trace hygiene and return vias."),
    expectedIntentSha256: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Require this exact saved .intent.json before checking."),
    camDir: z.string().min(1).optional().describe("Audit saved KiCad X2 copper and drills in this project folder."),
    railAmps: z.record(z.string().min(1), z.number().positive().max(10000)).optional().describe("Full-load A by exact net for width estimates."),
    drillProfile: release.drillProfile.optional().describe(
      "1 oz ring/gap preset or sourced minima. viaDrillMm is through only. Mixed pairs use pad gap.",
    ),
    mating: z.array(drawing).min(1).max(8).optional().describe("Check pad centers (board mm) and axes against a mating drawing."),
    pinChecks: z.array(pinCheck).min(1).max(32).optional().describe(
      "Check exact nets, resistor paths and pad centers.",
    ),
    drc: z.boolean().default(true).describe("False for targets only unless erc=true."),
    erc: z
      .boolean()
      .optional()
      .describe("Defaults on with schematic except for targets only."),
    parity: z.boolean().default(true).describe("Include schematic parity in DRC."),
    drcSeverity: z
      .enum(["project", "error", "all"])
      .default("project")
      .describe("Project mode respects .kicad_pro severities."),
    ercSeverity: z.enum(["all", "error"]).default("all"),
    limit: z.number().int().min(1).default(30).describe("Inline findings per section (cap 200)."),
    pcb: z.string().min(1).optional().describe("Project-relative .kicad_pcb path; defaults to board.kicad_pcb."),
    upgradePre10: z
      .boolean()
      .default(false)
      .describe("Upgrade numeric-net PCB in place before DRC."),
    locksApproved: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe("User approval text for locked-item upgrades."),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  longRunning: true,
  handler: (args, outerCtx) =>
    runDurable(outerCtx, "board_check", async (ctx) => {
      ctx = await isolateReview(ctx);
      if ((args.camDir || args.railAmps || args.lint || args.expectedIntentSha256) && !args.drc) throw new ToolError("Electrical and CAM review requires drc=true.", "invalid_args");
      if (args.drillProfile && !args.drc) throw new ToolError("drillProfile requires drc=true.", "invalid_args");
      const project = ctx.requireProject();
      const targets = (bytes: Buffer) => {
        const pins = args.pinChecks ? inspectPins(bytes.toString("utf8"), args.pinChecks) : undefined;
        const mating = args.mating ? inspectMating(bytes.toString("utf8"), args.mating) : undefined;
        return {
          data: { ...(mating ? { mating } : {}), ...(pins ? { pinChecks: pins, pinScope } : {}) },
          lines: [...(mating ? matingLines(mating) : []), ...(pins ? [pinScope, ...pinLines(pins)] : [])],
        };
      };
      const lines: string[] = [];
      // Coverage records what this invocation measured, never a release verdict.
      const coverage = {
        drc: "skipped", parity: "skipped", erc: "skipped", drillScreen: "skipped",
        electricalScreen: "skipped", camReadback: "unchecked", returnPaths: "unchecked", powerDelivery: "unchecked",
      };
      const payload: Record<string, unknown> = { coverage };
      if (!args.drc && (args.pinChecks || args.mating)) {
        if (args.upgradePre10) throw new ToolError("Upgrading requires drc=true.", "invalid_args");
        const { pcb } = await locateProject(project.dir, args.pcb);
        const bytes = await readFile(pcb);
        const result = targets(bytes);
        const pcbRevision = { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
        Object.assign(payload, result.data, { pcbRevision });
        lines.push(`Saved PCB ${pcbRevision.sha256} (DRC skipped)`, ...result.lines);
        if (!args.erc) return ok(lines.join("\n"), payload);
      }
      const effectiveLimit = Math.min(args.limit, 200);
      const cli = await requireKicad(ctx);
      const files = args.drc || args.pcb ? await locateProject(project.dir, args.pcb) : null;
      // Never publish a candidate's measurements as evidence for the main design.
      const alternate = files && files.pcb !== p(project, PROJECT_FILES.boardPcb);
      const reportDir = alternate
        ? `reports/boards/${createHash("sha256").update(relative(project.dir, files.pcb)).digest("hex").slice(0, 20)}`
        : PROJECT_FILES.reports;
      const drcPath = `${reportDir}/drc.json`;
      const ercPath = `${reportDir}/erc.json`;
      const schematicPath = files ? join(dirname(files.pcb), `${files.stem}.kicad_sch`) : p(project, PROJECT_FILES.boardSch);
      const hasSchematic = await exists(schematicPath);
      const runErcFlag = args.erc ?? hasSchematic;
      const initial = await captureDesignRevisionFromDirectory(project.dir);
      let measuredXml: string | undefined;
      const waivers = ctx.board ? [] : (project.manifest().allowedDrcWarnings ?? []);
      const evidenceRoot = project.reviewSource ? dirname(project.dir) : project.workspaceDir;
      const intent = args.drc && files ? await loadIntent(project.dir, files.pcb) : null;
      if (args.expectedIntentSha256 && intent?.sha256 !== args.expectedIntentSha256)
        throw new ToolError("Missing or changed design intent.", "precondition");
      let electricalRules: ReturnType<typeof verifyRequirements> | undefined;
      const evidenceKey = {
        projectDir: project.dir,
        ...(evidenceRoot ? { workspaceDir: evidenceRoot } : {}),
        checkId: "board-check-" + createHash("sha256").update(reportDir).digest("hex"),
        checkVersion: "1",
        engineVersion: cli.version,
        options: { ...args, intentSha256: intent?.sha256 ?? null, dependencies: (await snapshotProjectDependencies(project.dir)).revision },
        waivers,
      };
      const previous = await lookupVerificationEvidence({ ...evidenceKey, currentRevision: initial });
      payload["previousMeasurement"] = previous.fresh
        ? { revision: previous.originalRevision, basis: previous.reuseBasis }
        : { reason: previous.reason };
      payload["kicadCli"] = cli.version;

      if (args.drc) {
        const located = files ?? (await locateProject(project.dir, args.pcb));
        const boardPath = located.pcb;
        const boardText = await readFile(boardPath, "utf8");
        const legacyCount = legacyNetRefs(boardText);

        let pre10TemporaryUpgrade: { legacyItems: number; method: string } | undefined;

        if (legacyCount > 0 && args.upgradePre10) {
          assertEditAccess(ctx, "upgrade PCB in place");
          ctx.progress(0.1, "upgrading pre-10 board format");
          const outDir = join(
            project.dir,
            ".fabdesk",
            "board",
            "upgrade",
            new Date().toISOString().replace(/[:.]/g, "-"),
          );
          const runUpgradeCli = async (file: string) => {
            const useBundled = !ctx.services.settings?.()?.fpPcbBridgeUrl;
            const bundled = useBundled
              ? await findBundledKicadCli({ ...(ctx.signal ? { signal: ctx.signal } : {}) }).catch(() => null)
              : null;
            if (bundled && bundled.path !== cli.path && kicadVersionAtLeast(cli.version, bundled.version)) {
              try {
                await runKicadCli(bundled, ["pcb", "upgrade", "--force", file], {
                  ...(ctx.signal ? { signal: ctx.signal } : {}),
                });
                return;
              } catch (error) {
                if (!formatTooNew(error)) throw error;
              }
            }
            await runKicadCli(cli, ["pcb", "upgrade", "--force", file], {
              ...(ctx.signal ? { signal: ctx.signal } : {}),
            });
          };
          const upgraded = await upgradeCopy(boardPath, outDir, {
            kicad: async (file) => {
              await runUpgradeCli(file).catch(() => undefined);
            },
          });
          const replaced = await replaceBoardFile(ctx, {
            ...(args.locksApproved ? { locks_approved: args.locksApproved } : {}),
            candidate: upgraded.board,
            board: relative(project.dir, boardPath),
            reason: `pre-10 format upgrade (${upgraded.method})`,
          });
          lines.push(
            `Upgraded ${relative(project.dir, boardPath)} from pre-KiCad-10 (${upgraded.legacyBefore} numeric-net items): ${replaced.text}`,
          );
        }

        const outputRoot = projectOutputRoot(project, ctx.accessMode);
        const drcOut = await jailPath(outputRoot, drcPath);
        const checkedBoardBytes = await readFile(boardPath);
        const pcbRevision = {
          sha256: createHash("sha256").update(checkedBoardBytes).digest("hex"),
          bytes: checkedBoardBytes.byteLength,
        };
        const schematicParityRequested = Boolean(hasSchematic && args.parity && !ctx.board);
        const rootBoard = !ctx.board && boardPath === p(project, PROJECT_FILES.boardPcb);
        const dependencies = rootBoard ? await snapshotProjectDependencies(project.dir) : undefined;
        const hierarchy = rootBoard && schematicParityRequested ? await inspectSavedHierarchy(ctx, project, cli) : undefined;
        const scratch = await mkdtemp(join(tmpdir(), "fabdesk-v2-drc-"));
        let drc: Awaited<ReturnType<typeof ctx.services.kicad.runDrc>>;
        let schematicComps: ReturnType<typeof loadNetlist> | undefined;
        try {
          let drcBoardPath = boardPath;
          if (legacyCount > 0 && !args.upgradePre10) {
            ctx.progress(0.15, "upgrading temporary copy of pre-10 board for read-only DRC");
            const tempBoardDir = join(scratch, "board");
            await copySiblingDesignFiles(dirname(boardPath), tempBoardDir, basename(boardPath));
            const upgraded = await upgradeCopy(boardPath, tempBoardDir, {
              kicad: async (file) => {
                await runKicadCli(cli, ["pcb", "upgrade", "--force", file], {
                  ...(ctx.signal ? { signal: ctx.signal } : {}),
                }).catch(() => undefined);
              },
            });
            drcBoardPath = upgraded.board;
            pre10TemporaryUpgrade = { legacyItems: legacyCount, method: upgraded.method };
            lines.push(
              `Note: ${relative(project.dir, boardPath)} uses the pre-KiCad-10 numeric net format (${legacyCount} copper items); DRC ran on a temporary upgraded copy (${upgraded.method}) without modifying disk (pass upgradePre10=true to upgrade in place).`,
            );
          }
          ctx.progress(0.3, "running KiCad DRC with refilled zones");
          drc = await runLiveDrc(ctx, cli, {
            board: drcBoardPath,
            outFile: join(scratch, "drc.json"),
            severity: args.drcSeverity,
            refill: true,
            parity: schematicParityRequested,
            signal: ctx.signal,
          });
          if (hasSchematic) {
            const netlistXml = join(scratch, "netlist.xml");
            await runKicadCli(cli, ["sch", "export", "netlist", "--format", "kicadxml", "-o", netlistXml, schematicPath], {
              ...(ctx.signal ? { signal: ctx.signal } : {}),
            }).catch(() => undefined);
            const xml = await readFile(netlistXml, "utf8").catch(() => "");
            if (xml) { schematicComps = loadNetlist(xml); measuredXml=xml; }
          }
        } finally {
          await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
        }
        const schematicParityChecked = schematicParityRequested && drc.schematicParityChecked !== false;
        if (dependencies) await assertProjectDependencies(project.dir, dependencies);
        if (hierarchy && (await inspectSavedHierarchy(ctx, project, cli)).aggregateRevision !== hierarchy.aggregateRevision)
          throw new ToolError("Schematic changed during verification. Repeat board_check.", "precondition");
        if (!(await readFile(boardPath)).equals(checkedBoardBytes))
          throw new ToolError("PCB changed during verification. Repeat board_check on the saved revision.", "invalid_args");
        const result = targets(checkedBoardBytes);

        const profile = args.drillProfile ?? intent?.data.drillProfile;
        const drillScreen = inspectDrills(checkedBoardBytes, profile);
        coverage.drc = "measured";
        coverage.parity = schematicParityChecked ? "measured" : "skipped";
        coverage.drillScreen = drillScreen.status;
        payload["drillScreen"] = drillScreen;
        const engineering: Record<string, unknown> = {};
        const notes: string[] = [];
        const saved = checkedBoardBytes.toString("utf8");
        const powerNets = new Set<string>();
        const proText = await readFile(boardPath.replace(/\.kicad_pcb$/i, ".kicad_pro"), "utf8").catch(() => "");
        if (proText) {
          try {
            const pro = JSON.parse(proText) as {
              net_settings?: {
                netclass_assignments?: Record<string, string | string[]>;
                classes?: Array<{ name?: string; current_max_A?: number }>;
              };
            };
            const pwrClasses = new Set<string>();
            for (const c of pro.net_settings?.classes ?? []) {
              if (c.name && (c.current_max_A || /power|pwr|supply/i.test(c.name))) pwrClasses.add(c.name);
            }
            for (const [net, assigned] of Object.entries(pro.net_settings?.netclass_assignments ?? {})) {
              const list = Array.isArray(assigned) ? assigned : [assigned];
              if (list.some((c) => pwrClasses.has(c))) powerNets.add(net);
            }
          } catch {
            /* ignore malformed .kicad_pro */
          }
        }
        try {
          const screen = electrical(saved, { ...intent?.data.railAmps, ...args.railAmps }, {
            ...(schematicComps ? { comps: schematicComps } : {}),
            ...(powerNets.size ? { powerNets } : {}),
          });
          coverage.electricalScreen = "screened";
          engineering["electrical"] = screen.result;
          payload["electrical"] = screen.inline;
          notes.push(...screen.lines);
        } catch (e) {
          coverage.electricalScreen = "unavailable";
          notes.push("Electrical screen unavailable: " + String(e).slice(0, 180));
        }
        if (args.camDir) {
          try {
            const jlc = typeof profile === "string" &&
              drillScreen.status !== "profile_mismatch" && drillScreen.status !== "unavailable";
            const cam = await readCam(project.dir, args.camDir, saved, jlc);
            engineering["cam"] = cam.result;
            payload["cam"] = cam.inline;
            coverage.camReadback = "screened";
            coverage.returnPaths = cam.result.samples ? "sampled" : "unchecked";
            notes.push(...cam.lines);
          } catch (e) {
            if (e instanceof ToolError) throw e;
            coverage.camReadback = "unavailable";
            notes.push("CAM screen unavailable: " + String(e).slice(0, 180));
          }
          if (!(await readFile(boardPath)).equals(checkedBoardBytes))
            throw new ToolError("PCB changed during CAM review. Repeat board_check.", "precondition");
        }
        let intentRepair = false;
        if (intent) {
          const review = reviewIntent(saved, intent.data);
          const findings = review.checks.filter((c) => c.status !== "within");
          intentRepair = findings.some((c) => c.status === "outside");
          const overrides = {
            ...(args.drillProfile && JSON.stringify(args.drillProfile) !== JSON.stringify(intent.data.drillProfile)
              ? { drillProfile: args.drillProfile } : {}),
            ...(args.railAmps && Object.entries(args.railAmps).some(([net, amps]) => intent.data.railAmps?.[net] !== amps)
              ? { railAmps: args.railAmps } : {}),
          };
          engineering["intent"] = { ...intent, ...review, overrides };
          payload["intent"] = {
            file: intent.file,
            sha256: intent.sha256,
            overrides,
            findings: findings.slice(0, 10),
            manual: review.manual.slice(0, 5),
            count: findings.length,
            manualCount: review.manual.length,
          };
          notes.push(
            "Intent " +
              intent.file +
              ": " +
              findings.length +
              " outside or unchecked, " +
              review.manual.length +
              " manual. " +
              review.scope,
          );
          if (overrides.railAmps || overrides.drillProfile)
            notes.push("Explicit call values override saved settings for this check only.");
          for (const c of findings.slice(0, 5))
            notes.push(
              "  " +
                c.kind +
                " " +
                c.nets.join("/") +
                " target " +
                c.limit +
                ", measured " +
                (c.actual ?? "unknown"),
            );
          for (const item of review.manual.slice(0, 3)) notes.push("  Manual: " + item);
        }
        if (
          drc.counts.unconnected ||
          drc.violations.some((v) => v.rule === "shorting_items") ||
          intentRepair
        )
          notes.push(
            "For scoped copper fixes use board_route action=repair on this PCB, then repeat board_check.",
          );
        if (args.lint || intent?.data.rules) {
          const measured = captureDesignRevision({
            files: [{ path: "board.kicad_pcb", content: checkedBoardBytes }],
            ...(measuredXml ? { kicadXmlNetlist: measuredXml } : {}),
          });
          if (args.lint) {
            const lint = layoutReview(
              { ...measured.pcbAssignments, ...measured.physicalCopper },
              args.lint,
              effectiveLimit,
            );
            engineering["lint"] = payload["lint"] = lint;
            notes.push("Layout advisory findings: " + lint.count);
          }
          if (intent?.data.rules) {
            electricalRules = verifyRequirements(measured, intent.data.rules);
            engineering["electricalRules"] = payload["electricalRules"] = electricalRules;
            notes.push("Electrical requirements: " + electricalRules.status);
          }
        }
        const persistedDrc = {
          ...engineering,
          drillScreen,
          ...(dependencies ? { projectDependencies: dependencies } : {}),
          ...(hierarchy && schematicParityChecked ? { schematicHierarchy: {
            scope: "complete saved hierarchy", aggregateRevision: hierarchy.aggregateRevision,
            referencedSheetCount: hierarchy.sheets.length, complete: hierarchy.complete, source: hierarchy.source,
          } } : {}),
          ...result.data,
          ...drc,
          severity:args.drcSeverity,
          schematicParityChecked,
          pcbRevision,
        };
        const comparison = dependencies ? await compareDrc(drcOut, persistedDrc, {
          cli: cli.version, severity: args.drcSeverity, parity: schematicParityChecked,
          refill: true, dependencies: dependencies.revision,
        }) : undefined;
        ctx.signal.throwIfAborted();
        await jailPath(project.dir, drcPath);
        await writeJson(drcOut, { ...persistedDrc, ...comparison });

        const ordered = prioritizeChanges(drc, comparison);
        const parityCount = drc.schematicParity.length;
        const shownViolations = ordered.violations.slice(0, effectiveLimit);
        const shownUnconnected = ordered.unconnected.slice(0, effectiveLimit);
        const shownParity = ordered.schematicParity.slice(0, effectiveLimit);

        lines.push(
          `DRC (${relative(project.dir, boardPath)}, severity=${args.drcSeverity}, zones refilled, parity=${schematicParityChecked ? "checked" : "skipped"}): ` +
            `${drc.counts.errors} errors, ${drc.counts.warnings} warnings, ${drc.counts.unconnected} unconnected` +
            `${schematicParityChecked ? `, ${parityCount} parity` : ""}. Report: ${drcPath}`,
        );
        lines.push(...drillSummary(drillScreen), ...notes);
        if (comparison) lines.push(...changeSummary(comparison));
        Object.assign(payload, result.data);
        lines.push(...result.lines);
        for (const v of shownViolations) lines.push(`  ${ordered.label(v)}[DRC ${v.severity}] ${describeViolation(v)}`);
        if (drc.violations.length > shownViolations.length) {
          lines.push(`  ... (${drc.violations.length - shownViolations.length} more DRC items in ${drcPath})`);
        }
        for (const u of shownUnconnected) lines.push(`  ${ordered.label(u)}[OPEN] ${describeViolation(u)}`);
        if (drc.unconnected.length > shownUnconnected.length) {
          lines.push(`  ... (${drc.unconnected.length - shownUnconnected.length} more opens in ${drcPath})`);
        }
        for (const item of shownParity) lines.push(`  ${ordered.label(item)}[PARITY] ${describeViolation(item)}`);
        if (parityCount > shownParity.length) {
          lines.push(`  ... (${parityCount - shownParity.length} more parity items in ${drcPath})`);
        }

        payload["drc"] = {
          ...(comparison?.changes ? { changes: {
            ...comparison.changes, added: comparison.changes.added.length,
          } } : {}),
          pcb: relative(project.dir, boardPath),
          pcbRevision,
          ...(pre10TemporaryUpgrade ? { pre10TemporaryUpgrade } : {}),
          severity: args.drcSeverity,
          refillZones: true,
          schematicParityChecked,
          counts: { ...drc.counts, parity: parityCount },
          violations: shownViolations,
          unconnected: shownUnconnected,
          schematicParity: shownParity,
          truncated: {
            violations: Math.max(0, drc.violations.length - shownViolations.length),
            unconnected: Math.max(0, drc.unconnected.length - shownUnconnected.length),
            parity: Math.max(0, parityCount - shownParity.length),
          },
          reportPath: drcPath,
        };
      }

      if (runErcFlag) {
        if (!hasSchematic) {
          throw new ToolError("Cannot run ERC: board.kicad_sch does not exist.", "precondition");
        }
        if (ctx.board) {
          lines.push("ERC: skipped (assembly member DRC is PCB-only).");
        } else if (schematicPath === p(project, PROJECT_FILES.boardSch)) {
          const erc = await verify_erc.handler({ severity: args.ercSeverity, limit: effectiveLimit }, ctx);
          if (erc.text) lines.push(erc.text);
          const { measurement, ...summary } = erc.json as {
            measurement: { applicability: boolean; revisionStable: boolean; hierarchy: {
              complete: boolean; sheets: unknown[]; counts: { components: number };
            } };
          };
          coverage.erc = measurement.applicability && measurement.revisionStable ? "measured" : "incomplete";
          payload["erc"] = {
            ...summary, reportPath: ercPath, applicable: measurement.applicability,
            revisionStable: measurement.revisionStable, hierarchyComplete: measurement.hierarchy.complete,
            sheets: measurement.hierarchy.sheets.length, components: measurement.hierarchy.counts.components,
          };
        } else {
          ctx.progress(0.7, "running KiCad ERC");
          coverage.erc = "incomplete";
          const inspectCandidate = () => ctx.services.kicad.inspectSchematicHierarchy(cli, {
            projectDir: project.dir, rootSchematic: schematicPath, ownedFilesOnly: true,
            ...(files?.pro ? { projectFile: files.pro } : {}), signal: ctx.signal,
          });
          const hierarchy = await inspectCandidate();
          const ercOut = await jailPath(projectOutputRoot(project, ctx.accessMode), ercPath);
          if (!hierarchy.complete || hierarchy.counts.components === 0) {
            const reason = !hierarchy.complete
              ? `incomplete schematic hierarchy (${hierarchy.issues.map((i) => `${i.kind}: ${i.path}`).join(", ")})`
              : "saved schematic has 0 components";
            const summary = {
              applicable: false,
              reason,
              counts: { errors: 0, warnings: 0 },
              hierarchyComplete: hierarchy.complete,
              sheets: hierarchy.counts.sheets,
              components: hierarchy.counts.components,
              reportPath: ercPath,
            };
            await writeJson(ercOut, summary);
            lines.push(`ERC not applicable: ${reason}.`);
            payload["erc"] = summary;
          } else {
            const scratch = await mkdtemp(join(tmpdir(), "fabdesk-candidate-erc-"));
            let erc;
            try {
              erc = await ctx.services.kicad.runErc(cli, {
                schematic: schematicPath, outFile: join(scratch, "erc.json"),
                severity: args.ercSeverity, signal: ctx.signal,
              });
            } finally {
              await rm(scratch, { recursive: true, force: true });
            }
            if ((await inspectCandidate()).aggregateRevision !== hierarchy.aggregateRevision)
              throw new ToolError("Schematic changed during verification. Repeat board_check.", "precondition");
            ctx.signal.throwIfAborted();
            await jailPath(projectOutputRoot(project, ctx.accessMode), ercPath);
            await writeJson(ercOut, erc);
            coverage.erc = "measured";
            const shown = erc.violations.slice(0, effectiveLimit);
            lines.push(
              `ERC (${hierarchy.counts.sheets} sheet(s), ${hierarchy.counts.components} components): ` +
                `${erc.counts.errors} errors, ${erc.counts.warnings} warnings. Report: ${ercPath}`,
            );
            for (const v of shown) lines.push(`  [ERC ${v.severity}] ${describeViolation(v)}`);
            if (erc.violations.length > shown.length) {
              lines.push(`  ... (${erc.violations.length - shown.length} more ERC items in ${ercPath})`);
            }
            payload["erc"] = {
              applicable: true,
              counts: erc.counts,
              hierarchyComplete: hierarchy.complete,
              sheets: hierarchy.counts.sheets,
              components: hierarchy.counts.components,
              violations: shown,
              truncatedViolations: Math.max(0, erc.violations.length - shown.length),
              reportPath: ercPath,
            };
          }
        }
      }

      if (args.drc && coverage.erc === "skipped" && !ctx.board) lines.push("ERC skipped.");

      const outputRoot = projectOutputRoot(project, ctx.accessMode);
      const readiness = await evaluateSavedReadiness({
        sourceDir: project.dir,
        outputRoot,
        reportDir,
        schematicPath,
        ...(files ? { pcbPath: files.pcb } : {}),
        allowedWarnings: waivers,
        skipDrc: !args.drc,
        skipErc: !runErcFlag || !!ctx.board,
      });
      const current = await captureDesignRevisionFromDirectory(project.dir, {
        ...(measuredXml ? { kicadXmlNetlist: measuredXml } : {}),
        ...(schematicPath ? { rootSchematic: relative(project.dir, schematicPath) } : {}),
      });
      if (measuredXml && !alternate) {
        const parity = compareSchematicPcbParity(current);
        const examples: Array<{ kind: string; ref?: string; file?: string; reason: string }> = [
          ...parity.ambiguousMatches.slice(0, 5).map((a) => ({
            kind: "ambiguity",
            ...(a.ref ? { ref: a.ref } : {}),
            ...(a.file ? { file: a.file } : {}),
            reason: a.detail,
          })),
          ...parity.valueMismatches.slice(0, 3).map((v) => ({
            kind: "value",
            ref: v.ref,
            reason: `schematic=${v.schematic ?? "(none)"} vs pcb=${v.pcb ?? "(none)"}`,
          })),
          ...parity.footprintMismatches.slice(0, 3).map((f) => ({
            kind: "footprint",
            ref: f.ref,
            reason: `schematic=${f.schematic ?? "(none)"} vs pcb=${f.pcb ?? "(none)"}`,
          })),
        ].slice(0, 10);
        payload["structuralParity"] = {
          status: parity.status,
          schematicOnly: parity.schematicOnlyComponents.length,
          pcbOnly: parity.pcbOnlyComponents.length,
          mismatchedNets: parity.netMembershipMismatches.length,
          valueMismatches: parity.valueMismatches.length,
          footprintMismatches: parity.footprintMismatches.length,
          ambiguousMatches: parity.ambiguousMatches.length,
          ...(parity.reason ? { reason: parity.reason } : {}),
          ...(examples.length ? { examples } : {}),
        };
        if (parity.status !== "matched") {
          lines.push(
            `Structural parity note: ${parity.status} (schematicOnly=${parity.schematicOnlyComponents.length}, pcbOnly=${parity.pcbOnlyComponents.length}, nets=${parity.netMembershipMismatches.length}, values=${parity.valueMismatches.length}, footprints=${parity.footprintMismatches.length}, ambiguities=${parity.ambiguousMatches.length})` +
              (examples.length
                ? ` — e.g. ${examples.slice(0, 3).map((e) => `${e.ref ?? e.kind}${e.file ? `@${e.file}` : ""}: ${e.reason}`).join("; ")}`
                : ""),
          );
        }
      }
      if (initial.revisionId !== current.revisionId && !args.upgradePre10)
        throw new ToolError("Project changed during checks. Repeat board_check.", "precondition");
      if (
        args.drc &&
        files &&
        (await loadIntent(project.dir, files.pcb))?.sha256 !== intent?.sha256
      )
        throw new ToolError(
          "Intent changed during verification. Repeat board_check.",
          "precondition",
        );
      const artifactHashes: Record<string, string> = {};
      for (const path of [args.drc && drcPath, runErcFlag && !ctx.board && ercPath]) {
        if (path)
          artifactHashes[path] = createHash("sha256")
            .update(await readFile(join(outputRoot, path)))
            .digest("hex");
      }
      await recordVerificationEvidence(
        project.dir,
        {
          schema: 1,
          checkId: evidenceKey.checkId,
          checkVersion: evidenceKey.checkVersion,
          engineVersion: cli.version,
          options: evidenceKey.options,
          waivers,
          revision: current.revisionId,
          domainRevisions: computeDomainRevisions(current),
          dependencyCoverage: ["schematic", "pcb", "rules", "libraries"],
          artifactHashes,
          ...(intent ? {rulesHash:intent.sha256}:{}),
          status: readiness.verdict,
          findings: {...readiness, electricalRules,lint:payload["lint"]},
          recordedAt: new Date().toISOString(),
        },
        evidenceRoot,
      );
      payload["designRevision"] = current.revisionId;
      if (project.reviewSource) payload["reviewWorkspace"] = project.dir;
      payload["readiness"] = readiness;
      lines.push(readiness.summary);
      for (const gap of readiness.missingOrStaleChecks)
        if (gap.check === "dependencies") lines.push(gap.reason);
      ctx.progress(1, "done");
      return { ...ok(lines.join("\n"), payload), isError: false };
    }),
});

export const v2CheckTools = [board_check] as const;

function inspectDrills(bytes: Buffer, profile?: z.infer<typeof release.drillProfile>) {
  try {
    return release.screenDrills(bytes.toString("utf8"), profile);
  } catch (error) {
    // A supplemental parser must never suppress a valid native DRC report.
    return { status: "unavailable" as const, reason: String(error).slice(0, 200) };
  }
}

function drillSummary(screen: ReturnType<typeof inspectDrills>): string[] {
  if ("reason" in screen) return [`Drill screen unavailable: ${screen.reason}.`];
  const lines = [`Drill screen: ${screen.status} (${screen.holes} holes, ${screen.skippedCount} skipped items). ${screen.scope}`];
  if (!screen.profile) lines.push("Set drillProfile to jlcpcb-2layer-1oz or jlcpcb-multilayer-1oz for the matching stackup, or supply confirmed manufacturing limits.");
  if (screen.status === "profile_mismatch") lines.push(`Profile incompatible with ${screen.layers} copper layers. Check stackup and profile.`);
  for (const m of screen.results) {
    if (m.rule.endsWith("DrillMm") && m.limitMm === null) {
      const hole = m.worst[0]!;
      lines.push(`  ${m.rule}: minimum ${m.minimumMm.toFixed(4)} mm across ${m.count} at ${hole.x.toFixed(3)},${hole.y.toFixed(3)}. No limit supplied.`);
      continue;
    }
    if (m.limitMm !== null && !m.belowLimit) continue;
    const where = m.worst.map(h => `${h.id.slice(0, 48)} @ ${h.x.toFixed(3)},${h.y.toFixed(3)}`).join(" / ");
    lines.push(`  ${m.rule}: ${m.minimumMm.toFixed(4)} mm` +
      (m.limitMm === null ? "" : ` < ${m.limitMm} mm (${m.belowLimit} below limit)`) + ` at ${where}`);
  }
  if (screen.failedRules.length) lines.push("Check drill sizes, land dimensions and hole spacing against the selected limits. Recheck after edits.");
  if (screen.viaProcess?.requireFillCap) lines.push(`Via processing: ${screen.viaProcess.requireFillCap} need fill/cap, ${screen.viaProcess.missingAttributes} missing attributes. Review board_export target=vias and confirm supplier process.`);
  if (!screen.viaProcess) lines.push("Via processing unchecked.");
  return lines;
}
