import {reconcileAssembly} from "./assembly-review";
import { assemblySourcingHints } from "@fabdesk/kicad";
/**
 * Fabdesk v2 delivery tools: `render_view`, `board_export`, and `board_revision`.
 * Direct-engine rendering (bounded PNGs, never raw SVG dumps), flat typed fabrication exports
 * (fresh zone-refilled Gerbers, zero review-gate bureaucracy), and unified checkpoint/diff history.
 */
import { compareCamExports } from "../cam-reproducibility";
import {captureDesignRevisionFromDirectory} from "@fabdesk/board-diff";
import { readCam } from "./engineering";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { z } from "zod/v4";
import { isPcbFeature } from "@fabdesk/protocol";
import { readSavedBoardModels, runKicadCli } from "@fabdesk/kicad";
import { locateProject, release } from "@fabdesk/board-workflow";
import { adoptCandidate } from "../board-adopt";
import { csvRows } from "../bom-csv";
import { runDurable } from "../durable";
import { PROJECT_FILES, ensureDir, exists, jailPath, writeAtomic, writeJson } from "../fs";
import { isolateReview, assertEditAccess, projectOutputRoot } from "../access-policy";
import { evaluateSavedReadiness } from "../readiness";
import { defineTool, mutationInputObject, ToolError, type ToolImage } from "../registry";
import { writeJlcExports } from "../release-jlc";
import { bomDirOf, releaseHome, sha256Of, writeBomMeta } from "../release-state";
import { boardMemGiB, governor } from "../resources";
import {
  compactTaskComparison,
  compareTaskCheckpoint,
  listTaskCheckpoints,
  restoreTaskCheckpoint,
  retainTaskCheckpoint,
  taskCheckpointText,
} from "../task-checkpoints";
import { board_revision_diff, isGitRepo } from "../tools/board-diff";
import { findBoard, inspectSavedHierarchy, ok, p, requireBoard, requireKicad, requireSchematic } from "../tools/common";
import { nativeCamNeeded, nativeCamSources, writeNativeCam } from "../native-cam";
import { export_bom, export_zip, zipFiles } from "../tools/export";
import { pcbOverlays } from "../tools/pcb-overlays";
import { render_glb, render_view as v1_render_view } from "../tools/render";
import { render_publish } from "../tools/render-publish";

const Region = mutationInputObject({
  minX: z.number().finite(),
  minY: z.number().finite(),
  maxX: z.number().finite(),
  maxY: z.number().finite(),
});

export const render_view = defineTool({
  name: "render_view",
  boardScoped: true,
  toolset: "core",
  title: "Render PCB, schematic, 3D view, or publish handoff",
  description:
    "Render 2D PCB views (optional region crop, layers, courtyard/ratsnest/refdes overlays, reference/net highlights), rasterized schematic sheet PNGs (never raw SVG dumps), 3D raytraced PNG or GLB model (offline-safe), or publish canonical handoff previews+reports. Writes artifacts to renders/. Defaults to maxWidth=1024; set inlineImage=false to save tokens and return disk paths only.",
  inputSchema: {
    kind: z.enum(["pcb", "schematic", "3d", "publish"]).default("pcb"),
    view: z.enum(["top", "bottom", "perspective", "side"]).default("top").describe("3D raytraced PNG view angle (when kind='3d' and format='png')."),
    format: z.enum(["png", "glb"]).default("png").describe("3D output format (when kind='3d')."),
    quality: z.enum(["basic", "high"]).default("basic").describe("3D raytrace quality (when kind='3d' and format='png')."),
    region: Region.optional(),
    overlays: pcbOverlays,
    layers: z.array(z.string().min(1)).min(1).max(160).optional(),
    highlightReferences: z.array(z.string().min(1)).max(100).optional(),
    highlightNets: z.array(z.string().min(1)).max(100).optional(),
    maxWidth: z.number().int().min(320).max(4096).default(1024),
    inlineImage: z
      .boolean()
      .default(true)
      .describe("Include rasterized PNG inline in tool output. Set false to write to disk only (0 image tokens)."),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  longRunning: true,
  handler: async (args, ctx) => {
    ctx = await isolateReview(ctx);
    if (args.overlays?.length && args.kind !== "pcb")
      throw new ToolError("Overlays require kind=pcb.", "invalid_args");
    const project = ctx.requireProject();

    if (args.kind === "publish") {
      assertEditAccess(ctx, "publish handoff previews");
      const res = await render_publish.handler({ maxWidth: args.maxWidth }, ctx);
      const { images: rawImages, ...restRes } = res;
      if (!args.inlineImage) return restRes;
      // Never inline raw SVGs from publish output.
      const filtered = rawImages?.filter((img) => img.mime !== "image/svg+xml");
      return filtered?.length ? { ...restRes, images: filtered } : restRes;
    }

    if (args.kind === "3d") {
      if (args.format === "glb") {
        const res = await render_glb.handler(
          { ...(process.env["FABDESK_OFFLINE"] === "1" ? { localModelsOnly: true } : {}) },
          ctx,
        );
        const { images: _ignored, ...restRes } = res;
        return restRes;
      }
      const cli = await requireKicad(ctx);
      const board = await requireBoard(project);
      await ensureDir(p(project, PROJECT_FILES.renders));
      const outPath = p(project, PROJECT_FILES.renders, `board-3d-${args.view}.png`);
      const imported = !ctx.board ? project.manifest().importedBoard : undefined;
      const modelProjectDir = imported ? dirname(await jailPath(project.dir, imported.path)) : project.dir;
      const prepared = await ctx.services.kicad
        .prepareModels(cli, {
          board,
          modelProjectDir,
          signal: ctx.signal,
          allowOffline: true,
          localOnly: process.env["FABDESK_OFFLINE"] === "1",
        })
        .catch(() => ({ warnings: ["Model availability could not be determined."], partModels: undefined, missingModelRefs: undefined }));
      const height = Math.round((args.maxWidth * 3) / 4);
      await ctx.services.kicad.renderPng(cli, {
        board,
        output: outPath,
        view: args.view,
        width: args.maxWidth,
        height,
        quality: args.quality,
        ...(prepared?.partModels ? { partModels: prepared.partModels } : {}),
        modelProjectDir,
        signal: ctx.signal,
      });
      const relPath = relative(project.dir, outPath);
      const warnings = [...(prepared?.warnings ?? [])];
      const referencedModels = await readFile(board, "utf8")
        .then((text) => readSavedBoardModels(text).flatMap((fp) => fp.dnp ? [] : fp.models.filter(model => !model.hidden)))
        .catch(() => [] as string[]);
      const missing = prepared.missingModelRefs;
      if (missing?.length) {
        warnings.unshift(`Missing ${missing.length} model reference(s) for ${[...new Set(missing)].slice(0, 12).join(", ")}. Install the KiCad 3D libraries and point FABDESK_KICAD_MODELS at the folder containing *.3dshapes, or restore the referenced custom files.`);
      }
      return ok(
        `Rendered 3D ${args.view} PNG (${args.maxWidth}x${height}) to ${outPath}.${warnings.length ? `\nModel warnings: ${warnings.slice(0, 5).join("; ")}` : ""}`,
        {
          path: outPath,
          pngPath: outPath,
          relPath,
          view: args.view,
          width: args.maxWidth,
          height,
          modelsReferenced: referencedModels.length,
          modelsAvailable: missing && referencedModels.length ? missing.length === 0 : null,
          missingModelCount: missing?.length ?? null,
          missingModelRefs: missing ?? null,
          warnings,
        },
        args.inlineImage ? { images: [{ path: outPath, mime: "image/png" }] } : {},
      );
    }

    if (args.kind === "schematic") {
      const cli = await requireKicad(ctx);
      await requireSchematic(project);
      const hierarchy = await inspectSavedHierarchy(ctx, project, cli, { ownedFilesOnly: true });
      const exported = await ctx.services.kicad.exportOwnedSchematicSvg(cli, {
        projectDir: project.dir,
        hierarchy,
        circuit: false,
        signal: ctx.signal,
      });
      const outDir = await ensureDir(p(project, PROJECT_FILES.renders));
      const sheets: Array<{ name: string; svgPath: string; pngPath: string; relPngPath: string; width: number; height: number }> = [];
      const images: ToolImage[] = [];
      for (const [index, sheet] of exported.sheets.entries()) {
        const stem = index === 0 ? "schematic" : `schematic-${index + 1}`;
        const svgPath = join(outDir, `${stem}.svg`);
        const pngPath = join(outDir, `${stem}.png`);
        await writeAtomic(svgPath, sheet.svg);
        const raster = await ctx.services.kicad.rasterizeSvg(sheet.svg, { maxWidth: args.maxWidth });
        await writeAtomic(pngPath, raster.png);
        sheets.push({
          name: sheet.name,
          svgPath,
          pngPath,
          relPngPath: relative(project.dir, pngPath),
          width: raster.width,
          height: raster.height,
        });
        // Never inline raw SVG XML; attach bounded raster PNGs (at most 2 inline to keep context lean).
        if (args.inlineImage && images.length < 2) {
          images.push({ path: pngPath, mime: "image/png" });
        }
      }
      return ok(
        `Rendered ${sheets.length} schematic sheet(s): ${sheets.map((s) => `${s.pngPath} (${s.width}x${s.height})`).join(", ")}.`,
        { sourceRevision: exported.sourceRevision, sheets },
        images.length ? { images } : {},
      );
    }

    // kind === "pcb"
    const res = await v1_render_view.handler(
      {
        document: "pcb",
        ...(args.overlays ? { overlays: args.overlays } : {}),
        ...(args.region ? { region: args.region } : {}),
        ...(args.layers ? { layers: args.layers } : {}),
        ...(args.highlightReferences ? { highlightReferences: args.highlightReferences } : {}),
        ...(args.highlightNets ? { highlightNets: args.highlightNets } : {}),
        maxWidth: args.maxWidth,
      },
      ctx,
    );
    const { images: rawImages, ...restRes } = res;
    if (!args.inlineImage) {
      return restRes;
    }
    // Strip requiredInline so MAX_INLINE_IMAGE_BYTES protection always holds and never inline raw SVGs.
    const safeImages = rawImages
      ?.filter((img) => img.mime !== "image/svg+xml")
      .map(({ path, mime }) => ({ path, mime }));
    return safeImages?.length ? { ...restRes, images: safeImages } : restRes;
  },
});

const OverrideEntry = mutationInputObject({
  lcsc: z.string().regex(/^C\d{3,}$/),
  mpn: z.string().optional(),
  reason: z.string().optional(),
});

function assemblyScope(pcb: string) {
  const items = assemblySourcingHints(pcb);
  return items.length ? {
    notes: [`The PCB BOM covers placements only. Verify separate sourcing and installation for ${items.join(", ")}.`],
    data: { verifySeparateSourcing: items },
  } : { notes: [], data: {} };
}

export const board_export = defineTool({
  name: "board_export",
  boardScoped: true,
  toolset: "core",
  title: "Export fabrication, assembly, interchange, and stencil files",
  description:
    "Export manufacturing artifacts directly from saved KiCad files with zero review-gate blocking. Use odb or ipc2581 for interchange with audit.json. target='cam' writes fresh-zone-refilled Gerbers, separate PTH/NPTH drill+maps, BOM, pos, and optional Gerber render verification into outDir; 'gerbers' plots refilled-zone Gerbers; 'drill', 'bom', 'bom_jlc' (offline-safe LCSC/CPL), 'pos', 'zip', 'dxf', 'pdf', 'netlist', 'stencil', 'laser_stencil', and 'vias' (via-in-pad IPC-4761 check/apply) each run their engine directly.",
  inputSchema: {
    target: z.enum([
      "cam",
      "odb",
      "ipc2581",
      "gerbers",
      "drill",
      "bom",
      "bom_jlc",
      "pos",
      "zip",
      "dxf",
      "pdf",
      "netlist",
      "stencil",
      "laser_stencil",
      "vias",
    ]),
    outDir: z.string().min(1).optional().describe("Project-relative output directory (for cam; default 'exports/cam')."),
    overwrite: z.boolean().default(true).describe("For cam: allow writing into an existing output directory."),
    pcb: z.string().min(1).optional().describe("Project-relative .kicad_pcb path; default board.kicad_pcb."),
    variant: z.string().trim().min(1).max(100).optional().describe("Named KiCad variant for BOM, CAM assembly, ODB++ or IPC-2581."),
    dfmProfile: release.drillProfile.optional().describe("Fab drill/ring/gap profile included in the audit."),
    gerberPreset: z.enum(["production", "all"]).default("production"),
    verifyReproducibility: z.boolean().default(false).describe("For cam: run KiCad twice and compare the full artifact inventory."),
    verifyGerbers: z.boolean().default(true).describe("For cam: verify exported Gerbers against KiCad's plot."),
    dpi: z.number().int().min(100).max(1200).default(400),
    expectedBomRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    bomMode: z.enum(["physical_purchase", "engineering"]).default("physical_purchase"),
    allowPartial: z.boolean().default(false),
    boards: z.number().int().min(1).max(10000).default(5),
    offline: z.boolean().optional().describe("For bom_jlc: skip live online supplier fetches (defaults to FABDESK_OFFLINE=1)."),
    fMaxMm: z.number().positive().optional(),
    bMaxMm: z.number().positive().optional(),
    orderingCsv: z.string().min(1).optional(),
    heightsJson: z.string().min(1).optional(),
    overrides: z.record(z.string(), OverrideEntry).optional(),
    includeJlcPos: z
      .boolean()
      .default(false)
      .describe("For pos: also generate JLC pad-centre positions-jlc.csv (runs Gerber extraction)."),
    zipFilename: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.zip$/)
      .max(200)
      .default("fabrication.zip"),
    zipPackage: z.enum(["fabrication", "handoff"]).default("fabrication"),
    dxfLayers: z.array(z.string().min(1)).min(1).default(["F.Cu", "B.Cu", "Edge.Cuts"]),
    netlistFormat: z.enum(["kicadsexpr", "spice"]).default("kicadsexpr"),
    stencilSide: z.enum(["F", "B"]).default("F"),
    stencilThicknessMm: z.number().positive().max(2).optional(),
    stencilFrameMm: z.number().nonnegative().max(50).optional(),
    stencilPreset: z.enum(["mylar-uv", "kapton", "stainless-0.1"]).default("mylar-uv"),
    stencilKerfMm: z.number().nonnegative().max(0.5).optional(),
    stencilApertureOffsetMm: z.number().min(-0.5).max(0.5).optional(),
    applyViaFillCap: z
      .boolean()
      .default(false)
      .describe("For vias: write (filling yes) (capping yes) on via-in-pad / microvias via KiCad IPC adopt."),
    locksApproved: z.string().trim().min(1).optional(),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  longRunning: true,
  handler: (args, outerCtx) =>
    runDurable(outerCtx, "board_export", async (ctx) => {
      const project = ctx.requireProject();

      if (args.target === "bom") {
        if (args.dfmProfile || args.pcb)
          throw new ToolError("Project BOM uses declared sources. Omit pcb and dfmProfile.", "invalid_args");
        const result = await export_bom.handler({
          variant: args.variant,
          expectedRevision: args.expectedBomRevision,
          mode: args.bomMode,
          allowPartial: args.allowPartial,
        }, ctx);
        return { ...result, json: {
          ...(result.json as Record<string, unknown>),
          path: "exports/bom.csv",
          receiptPath: "exports/bom.coverage.json",
        } };
      }
      const variantArgs = args.variant ? ["--variant", args.variant] : [];
      if ((args.variant || args.dfmProfile) && !["cam", "odb", "ipc2581"].includes(args.target))
        throw new ToolError("Variant and DFM options require cam, odb or ipc2581.", "invalid_args");
      // Some KiCad builds silently export the default for unknown variant names.
      if (args.variant) {
        const { pcb } = await locateProject(project.dir, args.pcb);
        const pro = await jailPath(project.dir, pcb.replace(/\.kicad_pcb$/i, ".kicad_pro"));
        const config = JSON.parse(await readFile(pro, "utf8").catch(() => "{}"));
        const variants: unknown = config?.schematic?.variants;
        if (
          !Array.isArray(variants) ||
          !variants.some((v) => v === args.variant || v?.name === args.variant)
        )
          throw new ToolError(
            "Variant is not declared in the saved KiCad project.",
            "invalid_args",
          );
      }
      if (args.target === "odb" || args.target === "ipc2581") {
        const files = await locateProject(project.dir, args.pcb);
        const cli = await requireKicad(ctx);
        const help = await runKicadCli(cli, ["pcb", "export", args.target, "--help"], { tolerateExit: true, signal: ctx.signal });
        if (help.exitCode !== 0 || !/--check-zones\b/.test(help.stdout + help.stderr)) {
          throw new ToolError(
            `KiCad ${cli.version} cannot export ${args.target} with --check-zones. Set KICAD_CLI to a compatible executable, reconnect and check fabplane_status.`,
            "precondition",
          );
        }
        const revision = (await captureDesignRevisionFromDirectory(project.dir)).revisionId;
        const out = args.outDir ?? "exports/" + args.target;
        const path = out + "/" + files.stem + (args.target === "odb" ? ".zip" : ".xml");
        const dest = await jailPath(project.dir, path),
          auditPath = await jailPath(project.dir, out + "/audit.json");
        if (!args.overwrite && ((await exists(dest)) || (await exists(auditPath))))
          throw new ToolError("Export already exists.", "invalid_args");
        const scratch = await mkdtemp(join(tmpdir(), "fabdesk-interchange-"));
        try {
          const temp = join(scratch, basename(path));
          await runKicadCli(
            cli,
            ["pcb", "export", args.target, "--check-zones", ...variantArgs, "-o", temp, files.pcb],
            { signal: ctx.signal },
          );
          const bytes = await readFile(temp);
          if (!bytes.length) throw new ToolError("Empty interchange export.", "precondition");
          const dfm = args.dfmProfile
            ? release.screenDrills(await readFile(files.pcb, "utf8"), args.dfmProfile)
            : undefined;
          const readiness = await evaluateSavedReadiness({
            sourceDir: project.dir,
            outputRoot: projectOutputRoot(project, ctx.accessMode),
            pcbPath: files.pcb,
            schematicPath: join(dirname(files.pcb), files.stem + ".kicad_sch"),
            allowedWarnings: ctx.board ? [] : (project.manifest().allowedDrcWarnings ?? []),
          });
          if ((await captureDesignRevisionFromDirectory(project.dir)).revisionId !== revision)
            throw new ToolError("Design changed during export.", "precondition");
          const audit = {
            revision,
            readiness,
            engine: cli.version,
            variant: args.variant ?? null,
            dfm,
            dfmProfile: args.dfmProfile,
            artifactHashes: { [path]: createHash("sha256").update(bytes).digest("hex") },
          };
          await writeAtomic(dest, bytes);
          await writeAtomic(auditPath, JSON.stringify(audit, null, 2));
          return ok("Exported " + path + "\n" + readiness.summary, { path, ...audit });
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      }
      if (args.target === "cam") {
        const native = await nativeCamSources(project.dir);
        if (native && (nativeCamNeeded(native.stackup) || !(await findBoard(project)))) {
          const outRel = args.outDir ?? `${PROJECT_FILES.exports}/cam`;
          const outAbs = await jailPath(project.dir, outRel);
          const gerbers = join(outAbs, "gerbers");
          const drill = join(outAbs, "drill");
          await mkdir(gerbers, { recursive: true });
          await mkdir(drill, { recursive: true });
          const written = await writeNativeCam(project.dir, gerbers, drill);
          if (!written) throw new ToolError("Native stackup/geometry could not be exported.", "precondition");
          await writeJson(join(outAbs, "kicad-compatibility.json"), written.report);
          const exportedFiles = written.files.map((f) => relative(project.dir, f));
          return ok(
            `Exported native CAM for ${written.copperFiles} copper layers to ${outRel}/. ${written.report.summary}`,
            { files: exportedFiles, native: true, compatibility: written.report, outDir: outRel },
          );
        }
        const files = await locateProject(project.dir, args.pcb);
        const cli = await requireKicad(ctx);
        const scope = assemblyScope(await readFile(files.pcb,"utf8"));
        const outRel = args.outDir ?? `${PROJECT_FILES.exports}/cam`;
        const outAbs = await jailPath(project.dir, outRel);
        const existing = await readdir(outAbs).catch(() => [] as string[]);
        if (existing.length && !args.overwrite) {
          throw new ToolError(`${outRel} is not empty; pass overwrite=true or choose another outDir.`, "invalid_args");
        }
        const job = await governor().admit({
          cls: "light",
          label: "board_export cam",
          paths: [files.pcb],
          signal: ctx.signal,
          memGiB: await boardMemGiB([files.pcb]),
          onWait: (w) => ctx.progress(0, w),
        });
        try {
          const savedPcb = await readFile(files.pcb, "utf8");
          const sch = join(dirname(files.pcb), `${files.stem}.kicad_sch`);
          const revision = (await captureDesignRevisionFromDirectory(project.dir)).revisionId;
          const generate = async (outAbs: string, outRel: string, verifyGerbers: boolean) => {
            const gerbers = join(outAbs, "gerbers");
            const drill = join(outAbs, "drill");
            const asm = join(outAbs, "assembly");
            if (args.overwrite) {
              await Promise.all([
                rm(gerbers, { recursive: true, force: true }),
                rm(drill, { recursive: true, force: true }),
              ]);
            }
            await Promise.all([
              mkdir(gerbers, { recursive: true }),
              mkdir(drill, { recursive: true }),
              mkdir(asm, { recursive: true }),
            ]);
            ctx.progress(0.15, "exporting Gerbers (fresh zone fill) and drill");

            await release.exportCam(cli, files.pcb, gerbers, release.requiredLayers(savedPcb), ctx.signal);
            let gerbCheckResult: Awaited<ReturnType<typeof release.gerbCheck>> | null = null;
            if (verifyGerbers) {
              ctx.progress(0.5, "verifying Gerbers against KiCad plot");
              gerbCheckResult = await release.gerbCheck({
                gerbers,
                pcb: files.pcb,
                out: join(releaseHome(project.dir), `v2-cam-check-${Date.now().toString(36)}`),
                cli,
                dpi: args.dpi,
                signal: ctx.signal,
              });
            }
            for (const name of await readdir(gerbers)) {
              if (/\.drl$|-drl_map\./i.test(name)) {
                await rename(join(gerbers, name), join(drill, name));
              }
            }
            ctx.progress(0.8, "exporting BOM and placement CSV");

            const bomOut = join(asm, `${files.stem}-bom.csv`);
            const posOut = join(asm, `${files.stem}-pos.csv`);
            const runOpts = ctx.signal ? { signal: ctx.signal } : {};
            const wroteBom = await exists(sch);
            if (wroteBom) {
              await runKicadCli(
                cli,
                [
                  "sch",
                  "export",
                  "bom",
                  ...variantArgs,
                  "--fields",
                  "Reference,Value,Footprint,${QUANTITY},LCSC,MPN,Manufacturer",
                  "--labels",
                  "Designators,Value,Footprint,Qty,LCSC,MPN,Manufacturer",
                  "--group-by",
                  "Value,Footprint,LCSC,MPN",
                  "--ref-range-delimiter",
                  "",
                  "--exclude-dnp",
                  "--output",
                  bomOut,
                  sch,
                ],
                runOpts,
              );
            }
            await runKicadCli(
              cli,
              [
                "pcb",
                "export",
                "pos",
                ...variantArgs,
                "--format",
                "csv",
                "--units",
                "mm",
                "--side",
                "both",
                "--exclude-dnp",
                "--output",
                posOut,
                files.pcb,
              ],
              runOpts,
            );
            const exportedFiles = [
              ...(await readdir(gerbers)).map((n) => `${outRel}/gerbers/${n}`),
              ...(await readdir(drill)).map((n) => `${outRel}/drill/${n}`),
              ...(wroteBom ? [`${outRel}/assembly/${files.stem}-bom.csv`] : []),
              `${outRel}/assembly/${files.stem}-pos.csv`,
            ];
            return { exportedFiles, gerbCheckResult };
          };
          const { exportedFiles, gerbCheckResult } = await generate(outAbs, outRel, args.verifyGerbers);
          let reproducibility;
          if (args.verifyReproducibility) {
            const second = await mkdtemp(join(tmpdir(), "fabdesk-cam-"));
            try {
              const repeat = await generate(second, ".", false);
              const declaredArtifacts = [
                ...new Set([
                  ...exportedFiles.map((path) => relative(outRel, path)),
                  ...repeat.exportedFiles.map((path) => relative(".", path)),
                ]),
              ];
              reproducibility = await compareCamExports({ dirA: outAbs, dirB: second, declaredArtifacts });
            } finally {
              await rm(second, { recursive: true, force: true });
            }
          }
          if ((await captureDesignRevisionFromDirectory(project.dir)).revisionId !== revision)
            throw new ToolError("Design changed during CAM generation. Repeat export.", "precondition");
          const screen = await readCam(project.dir, outRel, savedPcb, false).catch((error) => ({
            lines: ["CAM screen unavailable: " + String(error).slice(0, 180)],
            inline: { status: "unavailable" },
          }));
          if ((await readFile(files.pcb, "utf8")) !== savedPcb)
            throw new ToolError("PCB changed during export. Repeat board_export.", "precondition");
          const failingLayers = gerbCheckResult
            ? Object.entries(gerbCheckResult.layers)
                .filter(([, v]) => !v.pass)
                .map(([k]) => k)
            : [];
          const artifactHashes: Record<string, string> = {};
          for (const rel of exportedFiles) {
            const bytes = await readFile(join(project.dir, rel));
            if (bytes) artifactHashes[rel] = createHash("sha256").update(bytes).digest("hex");
          }
          const readiness = await evaluateSavedReadiness({
            sourceDir: project.dir,
            outputRoot: projectOutputRoot(project, ctx.accessMode),
            pcbPath: files.pcb,
            schematicPath: sch,
            allowedWarnings: ctx.board ? [] : (project.manifest().allowedDrcWarnings ?? []),
          });
          let assembly: ReturnType<typeof reconcileAssembly> | {status:"unavailable"; reason:string} | null = null;
          if (exportedFiles.some(f=>f.endsWith("-bom.csv"))) {
            try {
              assembly = reconcileAssembly(
                await readFile(join(outAbs, "assembly", files.stem + "-bom.csv"), "utf8"),
                await readFile(join(outAbs, "assembly", files.stem + "-pos.csv"), "utf8"),
                savedPcb,
              );
            } catch (error) {
              assembly = {status:"unavailable", reason:String(error).slice(0,240)};
              screen.lines.push("Assembly reconciliation unavailable: " + assembly.reason);
            }
          }
          const dfm = args.dfmProfile ? release.screenDrills(savedPcb, args.dfmProfile) : undefined;
          const audit = {
            revision,
            artifactHashes,
            readiness,
            reproducibility,
            engine: cli.version,
            variant: args.variant ?? null,
            assembly,
            dfm,
            dfmProfile: args.dfmProfile,
          };
          await writeAtomic(join(outAbs, "audit.json"), JSON.stringify(audit, null, 2));
          ctx.progress(1, "done");
          return ok(
            `Exported CAM package (${exportedFiles.length} files, fresh zone fill) to ${outRel}.\n${readiness.summary}${reproducibility ? "\nRepeat export: " + (reproducibility.reproducible ? "matched" : "DIFFERENT, see audit.json") : ""}\n${screen.lines.join("\n")}${
              gerbCheckResult
                ? `\nGerber render check (${args.dpi} dpi): ${gerbCheckResult.pass ? "PASS" : `FAIL (${failingLayers.join(", ")})`}.`
                : ""
            }` + (scope.notes.length ? "\n" + scope.notes.join("\n") : ""),
            {
              ...scope.data,
              outDir: outRel,
              files: exportedFiles,
              ...audit,
              camScreen: screen.inline,
              ...(gerbCheckResult
                ? { gerberCheck: { pass: gerbCheckResult.pass, failingLayers, drill: gerbCheckResult.drill } }
                : {}),
            },
          );
        } finally {
          job.release();
        }
      }

      if (args.target === "gerbers") {
        const native = await nativeCamSources(project.dir);
        if (native && (nativeCamNeeded(native.stackup) || !(await findBoard(project)))) {
          const outDir = await ensureDir(p(project, PROJECT_FILES.exports, "gerbers"));
          const written = await writeNativeCam(project.dir, outDir, outDir);
          if (!written) throw new ToolError("Native stackup/geometry could not be exported.", "precondition");
          const relFiles = written.files.map((f) => relative(project.dir, f));
          const inventoryPath = join(outDir, "gerbers.inventory.json");
          await writeJson(inventoryPath, {
            contract: "fabplane.cam-inventory.v1",
            native: true,
            copperLayers: written.copperFiles,
            compatibility: written.report,
            files: written.files.map((f) => basename(f)),
          });
          return ok(`Exported ${written.copperFiles} native copper Gerber(s) to exports/gerbers/. ${written.report.summary}`, {
            files: relFiles,
            native: true,
            compatibility: written.report,
            inventoryPath: relative(project.dir, inventoryPath),
          });
        }
        const cli = await requireKicad(ctx);
        const board = args.pcb ? await jailPath(project.dir, args.pcb) : await requireBoard(project);
        const outDir = await ensureDir(p(project, PROJECT_FILES.exports, "gerbers"));
        const pcbSha256 = createHash("sha256").update(await readFile(board)).digest("hex");
        const { paths } = await ctx.services.kicad.exportGerbers(cli, {
          board,
          outDir,
          preset: args.gerberPreset,
          signal: ctx.signal,
        });
        const relFiles = paths.map((f) => relative(project.dir, f));
        const inventoryPath = join(outDir, "gerbers.inventory.json");
        await writeJson(inventoryPath, {
          contract: "fabplane.cam-inventory.v1",
          pcbSha256,
          preset: args.gerberPreset,
          checkZones: true,
          options: {
            layers:
              args.gerberPreset === "all"
                ? "all enabled"
                : "*.Cu,F.Mask,B.Mask,F.Paste,B.Paste,F.Silkscreen,B.Silkscreen,Edge.Cuts",
          },
          files: paths.map((f) => basename(f)),
        });
        return ok(`Exported ${relFiles.length} refilled-zone Gerber file(s) to exports/gerbers/.`, {
          files: relFiles,
          preset: args.gerberPreset,
          inventoryPath: relative(project.dir, inventoryPath),
        });
      }

      if (args.target === "drill") {
        const native = await nativeCamSources(project.dir);
        if (native && (nativeCamNeeded(native.stackup) || !(await findBoard(project)))) {
          const outDir = await ensureDir(p(project, PROJECT_FILES.exports, "gerbers"));
          const written = await writeNativeCam(project.dir, outDir, outDir);
          if (!written) throw new ToolError("Native stackup/geometry could not be exported.", "precondition");
          const drills = written.files.filter((f) => f.endsWith(".drl"));
          const inventoryPath = join(outDir, "drills.inventory.json");
          await writeJson(inventoryPath, {
            contract: "fabplane.cam-inventory.v1",
            native: true,
            compatibility: written.report,
            files: drills.map((f) => basename(f)),
          });
          return ok(`Exported ${drills.length} native drill file(s). ${written.report.summary}`, {
            files: drills.map((f) => relative(project.dir, f)),
            native: true,
            compatibility: written.report,
            inventoryPath: relative(project.dir, inventoryPath),
          });
        }
        const cli = await requireKicad(ctx);
        const board = args.pcb ? await jailPath(project.dir, args.pcb) : await requireBoard(project);
        const outDir = await ensureDir(p(project, PROJECT_FILES.exports, "gerbers"));
        const pcbSha256 = createHash("sha256").update(await readFile(board)).digest("hex");
        const { paths } = await ctx.services.kicad.exportDrill(cli, { board, outDir, signal: ctx.signal });
        const relFiles = paths.map((f) => relative(project.dir, f));
        const inventoryPath = join(outDir, "drills.inventory.json");
        await writeJson(inventoryPath, {
          contract: "fabplane.cam-inventory.v1",
          pcbSha256,
          options: { format: "excellon", separatePthNpth: true, mapFormat: "svg", report: true },
          files: paths.map((f) => basename(f)),
        });
        return ok(`Exported ${relFiles.length} Excellon drill file(s) to exports/gerbers/.`, {
          files: relFiles,
          separatedPthNpth: true,
          mapFormat: "svg",
          inventoryPath: relative(project.dir, inventoryPath),
        });
      }

      if (args.target === "bom_jlc") {
        const files = await locateProject(project.dir, args.pcb);
        const out = bomDirOf(project.dir);
        const offline = args.offline ?? process.env["FABDESK_OFFLINE"] === "1";
        const heights = args.heightsJson ? await jailPath(project.dir, args.heightsJson) : undefined;
        const ordering = args.orderingCsv ? await jailPath(project.dir, args.orderingCsv) : undefined;
        const r = await release.bomCheck({
          project: dirname(files.pcb),
          stem: files.stem,
          out,
          boards: args.boards,
          ...(args.fMaxMm !== undefined ? { fMax: args.fMaxMm } : {}),
          ...(args.bMaxMm !== undefined ? { bMax: args.bMaxMm } : {}),
          ...(heights ? { heights } : {}),
          ...(ordering ? { ordering } : {}),
          ...(offline ? { offline: true } : {}),
          ...(args.overrides ? { overrides: args.overrides } : {}),
          signal: ctx.signal,
          onProgress: (done, total, what) => ctx.progress(Math.min(0.95, done / Math.max(1, total)), `${done}/${total} ${what}`),
        });
        await writeBomMeta(project.dir, {
          at: new Date().toISOString(),
          boardSha256: (await sha256Of(files.pcb)) ?? "",
          stem: files.stem,
          boards: args.boards,
          offline,
          summary: r.summary,
          lines: r.lines,
          placements: r.placements,
        });
        const scope = assemblyScope(await readFile(files.pcb, "utf8"));
        const unresolved = r.records.filter((rec) => rec.status !== "RESOLVED");
        const relOut = relative(project.dir, out);
        return ok(
          [
            `JLC BOM check (${offline ? "offline" : "online"}): ${r.lines} lines / ${r.placements} placements; ${Object.entries(r.summary).map(([k, v]) => `${k}=${v}`).join(", ")}; JLC rotation offsets=${r.rotation_offsets}.`,
            ...scope.notes,
            ...unresolved.slice(0, 25).map((u) => `- ${u.status} ${u.refs.slice(0, 6).join(",")}: ${u.reason ?? u.line}`),
            `Files: ${relOut}/bom-decisions.json, ${relOut}/bom-decisions.csv, ${relOut}/cpl-jlc.csv`,
          ].join("\n"),
          {
            offline,
            summary: r.summary,
            lines: r.lines,
            placements: r.placements,
            ...scope.data,
            rotationOffsets: r.rotation_offsets,
            unresolved: unresolved.slice(0, 30),
            dir: relOut,
          },
        );
      }

      if (args.target === "pos") {
        const cli = await requireKicad(ctx);
        const board = args.pcb ? await jailPath(project.dir, args.pcb) : await requireBoard(project);
        await ensureDir(p(project, PROJECT_FILES.exports));
        const output = p(project, PROJECT_FILES.exports, "positions.csv");
        await ctx.services.kicad.exportPos(cli, { board, output, signal: ctx.signal });
        let featureCount = 0;
        if (args.bomMode === "physical_purchase") {
          const footprints = new Map(readSavedBoardModels(await readFile(board, "utf8")).map((fp) => [fp.ref, fp]));
          const [header, ...rows] = csvRows(await readFile(output, "utf8"));
          if (header) {
            const refIdx = header.findIndex((key) => /^(ref|reference)$/i.test(key.trim()));
            if (refIdx >= 0) {
              const kept = rows.filter((row) => {
                const fp = footprints.get(row[refIdx] ?? "");
                if (!fp) return true;
                if (isPcbFeature(fp.footprint)) {
                  featureCount++;
                  return false;
                }
                return !fp.dnp;
              });
              const csv = (rs: string[][]) =>
                rs.map((r) => r.map((v) => `"${v.replaceAll('"', '""')}"`).join(",")).join("\n") + "\n";
              await writeAtomic(output, csv([header, ...kept]));
            }
          }
        }
        let jlc: Awaited<ReturnType<typeof writeJlcExports>> | undefined;
        if (args.includeJlcPos) {
          const scratch = await mkdtemp(join(tmpdir(), "fabdesk-v2-pos-jlc-"));
          try {
            jlc = await writeJlcExports({
              exportGerbers: (outDir) => ctx.services.kicad.exportGerbers(cli, { board, outDir, signal: ctx.signal }),
              projectDir: project.dir,
              pcb: board,
              stem: basename(board, ".kicad_pcb"),
              posCsv: output,
              outDir: p(project, PROJECT_FILES.exports),
              scratchDir: scratch,
              signal: ctx.signal,
            });
          } finally {
            await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
          }
        }
        return ok(
          `Exported exports/positions.csv (${args.bomMode}; ${featureCount} PCB feature(s) excluded).${jlc ? ` JLC CPL: ${relative(project.dir, jlc.cpl)}. ${jlc.summary.pass} pass, ${jlc.summary.fail} failed [${jlc.failing.slice(0,15).join(", ")}], ${jlc.summary.noFootprint.length} unverified. See exports/placement-verification.json and exports/placement-overlay.svg.` : ""}`,
          {
            path: `${PROJECT_FILES.exports}/positions.csv`,
            mode: args.bomMode,
            featuresExcluded: featureCount,
            ...(jlc ? { jlc: { cpl: relative(project.dir, jlc.cpl), bom: relative(project.dir, jlc.bom), report: relative(project.dir,jlc.report), overlay: relative(project.dir,jlc.overlay), failing:jlc.failing, ...jlc.summary } } : {}),
          },
        );
      }

      if (args.target === "zip") {
        if (args.zipPackage === "handoff") {
          return export_zip.handler({ filename: args.zipFilename, package: "handoff" }, ctx);
        }
        const collectCamEntries = async (dirAbs: string): Promise<Array<{ name: string; path: string }>> => {
          const entries: Array<{ name: string; path: string }> = [];
          const walk = async (rel: string) => {
            const cur = rel ? join(dirAbs, rel) : dirAbs;
            const list = await readdir(cur, { withFileTypes: true }).catch(() => []);
            for (const entry of list) {
              if (entry.isSymbolicLink()) continue;
              const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
              const abs = join(cur, entry.name);
              if (entry.isDirectory()) {
                await walk(nextRel);
              } else if (entry.isFile() && !/\.zip$/i.test(entry.name)) {
                entries.push({ name: nextRel, path: abs });
              }
            }
          };
          await walk("");
          return entries;
        };

        if (args.outDir) {
          const srcAbs = await jailPath(project.dir, args.outDir);
          const entries = await collectCamEntries(srcAbs);
          if (!entries.length) {
            throw new ToolError(`No fabrication files found under ${args.outDir}.`, "precondition");
          }
          const exportsDir = await ensureDir(p(project, PROJECT_FILES.exports));
          const output = join(exportsDir, args.zipFilename);
          await zipFiles(output, entries);
          const size = (await stat(output)).size;
          return ok(
            `Wrote exports/${args.zipFilename} from ${args.outDir} (${entries.length} files, ${size} bytes).`,
            { path: output, sourceDir: args.outDir, files: entries.map((e) => e.name), size },
          );
        }

        const findUniqueCamDir = async (): Promise<string | null> => {
          const exportsDir = p(project, PROJECT_FILES.exports);
          const subdirs = await readdir(exportsDir, { withFileTypes: true }).catch(() => []);
          const camCandidates: string[] = [];
          if (await exists(join(exportsDir, "cam", "gerbers"))) {
            camCandidates.push("exports/cam");
          }
          for (const d of subdirs) {
            if (!d.isDirectory() || d.name === "cam" || d.name === "gerbers") continue;
            if (await exists(join(exportsDir, d.name, "gerbers"))) {
              camCandidates.push(`${PROJECT_FILES.exports}/${d.name}`);
            }
          }
          return camCandidates.length === 1 ? camCandidates[0]! : null;
        };

        // If board_export(target='cam') produced a single CAM directory and exports/gerbers does
        // not exist, package that CAM directory even if standalone exports/bom.csv or positions.csv
        // also exist (otherwise export_zip would silently ship a BOM/POS-only archive with no Gerbers).
        const exportsDir = p(project, PROJECT_FILES.exports);
        const hasStandaloneGerbers = await exists(join(exportsDir, "gerbers"));
        if (!hasStandaloneGerbers) {
          const camRel = await findUniqueCamDir();
          if (camRel) {
            const entries = await collectCamEntries(join(project.dir, camRel));
            if (entries.length) {
              await ensureDir(exportsDir);
              const output = join(exportsDir, args.zipFilename);
              await zipFiles(output, entries);
              const size = (await stat(output)).size;
              return ok(
                `Wrote exports/${args.zipFilename} from ${camRel} (${entries.length} files, ${size} bytes).`,
                { path: output, sourceDir: camRel, files: entries.map((e) => e.name), size },
              );
            }
          }
        }

        try {
          return await export_zip.handler({ filename: args.zipFilename, package: "fabrication" }, ctx);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/no fabrication outputs found/i.test(msg)) throw err;
          const camRel = await findUniqueCamDir();
          if (camRel) {
            const entries = await collectCamEntries(join(project.dir, camRel));
            if (entries.length) {
              await ensureDir(exportsDir);
              const output = join(exportsDir, args.zipFilename);
              await zipFiles(output, entries);
              const size = (await stat(output)).size;
              return ok(
                `Wrote exports/${args.zipFilename} from ${camRel} (${entries.length} files, ${size} bytes).`,
                { path: output, sourceDir: camRel, files: entries.map((e) => e.name), size },
              );
            }
          }
          throw err;
        }
      }

      if (args.target === "dxf") {
        const cli = await requireKicad(ctx);
        const board = args.pcb ? await jailPath(project.dir, args.pcb) : await requireBoard(project);
        const outDir = await ensureDir(p(project, PROJECT_FILES.exports, "dxf"));
        const { paths } = await ctx.services.kicad.exportDxf(cli, {
          board,
          outDir,
          layers: args.dxfLayers,
          signal: ctx.signal,
        });
        const relFiles = paths.map((f) => relative(project.dir, f));
        return ok(`Exported ${relFiles.length} DXF file(s) to exports/dxf/.`, { files: relFiles, layers: args.dxfLayers });
      }

      if (args.target === "pdf") {
        const cli = await requireKicad(ctx);
        const schematic = await requireSchematic(project);
        await ensureDir(p(project, PROJECT_FILES.exports));
        const output = p(project, PROJECT_FILES.exports, "schematic.pdf");
        await ctx.services.kicad.exportSchematicPdf(cli, { schematic, output, signal: ctx.signal });
        return ok("Exported exports/schematic.pdf.", { path: `${PROJECT_FILES.exports}/schematic.pdf` });
      }

      if (args.target === "netlist") {
        const cli = await requireKicad(ctx);
        const schematic = await requireSchematic(project);
        await ensureDir(p(project, PROJECT_FILES.exports));
        const ext = args.netlistFormat === "spice" ? "cir" : "net";
        const output = p(project, PROJECT_FILES.exports, `netlist.${ext}`);
        await ctx.services.kicad.exportNetlist(cli, {
          schematic,
          output,
          format: args.netlistFormat,
          signal: ctx.signal,
        });
        return ok(`Exported exports/netlist.${ext} (${args.netlistFormat}).`, {
          path: `${PROJECT_FILES.exports}/netlist.${ext}`,
          format: args.netlistFormat,
        });
      }

      if (args.target === "stencil") {
        const board = args.pcb ? await jailPath(project.dir, args.pcb) : await requireBoard(project);
        const outDir = await ensureDir(p(project, PROJECT_FILES.exports, "stencil"));
        const res = await ctx.services.kicad.exportStencil({
          board,
          outDir,
          side: args.stencilSide,
          ...(args.stencilThicknessMm !== undefined ? { thicknessMm: args.stencilThicknessMm } : {}),
          ...(args.stencilFrameMm !== undefined ? { frameMm: args.stencilFrameMm } : {}),
          ...(args.stencilApertureOffsetMm !== undefined ? { apertureOffsetMm: args.stencilApertureOffsetMm } : {}),
        });
        return ok(
          `Exported 3D-printed ${args.stencilSide} paste stencil (${res.apertureCount}/${res.padCount} apertures) to exports/stencil/.`,
          res,
        );
      }

      if (args.target === "laser_stencil") {
        const board = args.pcb ? await jailPath(project.dir, args.pcb) : await requireBoard(project);
        const outDir = await ensureDir(p(project, PROJECT_FILES.exports, "laser-stencil"));
        const res = await ctx.services.kicad.exportLaserStencil({
          board,
          outDir,
          side: args.stencilSide,
          preset: args.stencilPreset,
          ...(args.stencilThicknessMm !== undefined ? { thicknessMm: args.stencilThicknessMm } : {}),
          ...(args.stencilFrameMm !== undefined ? { frameMm: args.stencilFrameMm } : {}),
          ...(args.stencilKerfMm !== undefined ? { kerfMm: args.stencilKerfMm } : {}),
          ...(args.stencilApertureOffsetMm !== undefined ? { apertureOffsetMm: args.stencilApertureOffsetMm } : {}),
        });
        return ok(
          `Exported laser ${args.stencilSide} paste stencil (${res.presetTitle}, ${res.apertureCount}/${res.padCount} apertures) to exports/laser-stencil/.`,
          res,
        );
      }

      // target === "vias"
      const files = await locateProject(project.dir, args.pcb);
      const boardText = await readFile(files.pcb, "utf8");
      const bindings = release.viaBindings(files.pcb, release.classifyVias(boardText));
      let adoption: Awaited<ReturnType<typeof adoptCandidate>> | null = null;
      if (args.applyViaFillCap && bindings.missing.length) {
        const work = await jailPath(project.dir, `.fabdesk/v2-vias/${Date.now().toString(36)}`);
        await mkdir(work, { recursive: true });
        const appliedText = release.applyViaBindings(boardText, bindings.missing);
        const candBoard = join(work, basename(files.pcb));
        await writeFile(candBoard, appliedText, "utf8");
        adoption = await adoptCandidate(ctx, {
          candidate: candBoard,
          board: relative(project.dir, files.pcb),
          reason: `IPC-4761 fill+cap on ${bindings.missing.length} via-in-pad/microvia(s)`,
          ...(args.locksApproved ? { locks_approved: args.locksApproved } : {}),
        });
      }
      return ok(
        `Via-in-pad / microvia check: ${bindings.record.counts.require_fill_cap} require fill+cap, ${bindings.missing.length} missing attributes.${
          adoption ? `\n${adoption.text}` : ""
        }`,
        {
          counts: bindings.record.counts,
          missingCount: bindings.missing.length,
          ...(adoption ? { adoption: adoption.data } : {}),
        },
      );
    }),
});

export const board_revision = defineTool({
  name: "board_revision",
  boardScoped: true,
  toolset: "core",
  title: "Save, list, compare, restore, or diff board revisions",
  description:
    "Single checkpoint and revision-diff tool for saved KiCad files. action='save' saves a named checkpoint/baseline; 'list' lists saved checkpoints; 'compare' compares a checkpoint against current files; 'restore' restores a checkpoint safely (retaining displaced work); 'diff' computes a structured part/net/copper diff between two git refs, saved comparison points, or worktree.",
  inputSchema: {
    action: z.enum(["save", "list", "compare", "restore", "diff"]),
    name: z.string().min(1).max(100).optional(),
    label: z.string().trim().min(1).max(100).optional().describe("Alias for name when saving a checkpoint."),
    reason: z.string().min(1).max(1000).optional(),
    role: z.enum(["checkpoint", "baseline"]).default("checkpoint"),
    scope: z
      .strictObject({
        nets: z.array(z.string().min(1)).optional(),
        references: z.array(z.string().min(1)).optional(),
      })
      .optional(),
    checkpointId: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("Checkpoint ID (e.g. task-...) or saved checkpoint name."),
    expectedRevision: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional()
      .describe("Optional current revision guard for action='restore'; auto-computed from current saved files when omitted."),
    from: z.string().min(1).optional().describe("For action='diff': older ref (default 'HEAD')."),
    to: z.string().min(1).optional().describe("For action='diff': newer ref (default 'worktree')."),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: false,
  },
  handler: async (args, ctx) => {
    const project = ctx.requireProject();

    const resolveCheckpointId = async (raw: string): Promise<string> => {
      const checkpoints = await listTaskCheckpoints(project);
      const exactId = checkpoints.find((c) => c.id === raw);
      if (exactId) return exactId.id;
      const byName = [...checkpoints]
        .reverse()
        .find((c) => c.name === raw || c.name.toLowerCase() === raw.toLowerCase());
      if (byName) return byName.id;
      const available = checkpoints.length
        ? ` Available checkpoints: ${checkpoints.map((c) => `${c.id} ("${c.name}")`).join(", ")}.`
        : " No checkpoints have been saved yet.";
      throw new ToolError(`Checkpoint "${raw}" was not found.${available}`, "not_found");
    };

    if (args.action === "diff") {
      const usingDefaultGitDiff = (!args.from || args.from === "HEAD") && (!args.to || args.to === "worktree");
      if (usingDefaultGitDiff && !(await isGitRepo(project.dir, ctx.signal))) {
        const checkpoints = await listTaskCheckpoints(project);
        if (!checkpoints.length) {
          throw new ToolError(
            "Project is not a git repository and no checkpoints have been saved yet. Run board_revision with action='save' to save a baseline checkpoint first.",
            "precondition",
          );
        }
        const target = checkpoints.find((c) => c.role === "baseline") ?? checkpoints[checkpoints.length - 1]!;
        const comparison = await compareTaskCheckpoint(project, target.id);
        if (!comparison) return ok(taskCheckpointText(comparison), null);
        const reportRel = `.fabdesk/task-checkpoints/comparisons/${comparison.checkpointId}-${comparison.currentRevision}.json`;
        await writeJson(await jailPath(project.dir, reportRel), comparison);
        return ok(
          `Project is not a git repository; comparing against saved checkpoint ${comparison.checkpointId} ("${target.name}") instead.\n${taskCheckpointText(comparison)}`,
          { ...compactTaskComparison(comparison), report: reportRel, fallback: "checkpoint" },
        );
      }
      return board_revision_diff.handler(
        { from: args.from ?? "HEAD", to: args.to ?? "worktree" },
        ctx,
      );
    }

    if (args.action === "save") {
      const name = args.name ?? args.label ?? `checkpoint-${Date.now().toString(36)}`;
      const reason = args.reason ?? "saved checkpoint";
      const checkpoint = await retainTaskCheckpoint(
        project,
        {
          name,
          reason,
          role: args.role,
          ...(args.scope
            ? { scope: { nets: args.scope.nets ?? [], references: args.scope.references ?? [] } }
            : {}),
        },
        ctx.services.runtimeId,
      );
      return ok(`Saved ${args.role} checkpoint ${checkpoint.id} ("${name}").`, checkpoint);
    }

    if (args.action === "list") {
      const checkpoints = await listTaskCheckpoints(project);
      return ok(
        checkpoints.length
          ? checkpoints.map((c) => `- ${c.id} (${c.role}): ${c.name} — ${c.reason}`).join("\n")
          : "No checkpoints saved yet.",
        { checkpoints },
      );
    }

    if (args.action === "restore") {
      const rawTarget = args.checkpointId ?? args.name;
      if (!rawTarget) {
        throw new ToolError(
          "action='restore' requires checkpointId (or checkpoint name from action='list').",
          "invalid_args",
        );
      }
      const targetId = await resolveCheckpointId(rawTarget);
      let expectedRevision = args.expectedRevision;
      if (!expectedRevision) {
        const current = await compareTaskCheckpoint(project, targetId);
        if (!current) {
          throw new ToolError(`Could not compute current revision for checkpoint ${targetId}.`, "precondition");
        }
        expectedRevision = current.currentRevision;
      }
      const recovery = ctx.services.design.withSavedFilesRecovery;
      if (!recovery) {
        throw new ToolError("Saved-file recovery is unavailable in this runtime.", "unavailable");
      }
      const restored = await restoreTaskCheckpoint(
        project,
        targetId,
        expectedRevision,
        args.reason ?? `restore ${targetId}`,
        ctx.services.runtimeId,
        (replace) => recovery(project.dir, replace),
      );
      return ok(
        `Restored checkpoint ${targetId}; displaced work saved as ${restored.displacedCheckpointId}.`,
        restored,
      );
    }

    // compare
    const rawCompareTarget = args.checkpointId ?? args.name;
    let compareId = rawCompareTarget ? await resolveCheckpointId(rawCompareTarget) : undefined;
    if (!compareId) {
      const checkpoints = await listTaskCheckpoints(project);
      const fallback = checkpoints.find((c) => c.role === "baseline") ?? checkpoints[checkpoints.length - 1];
      compareId = fallback?.id;
    }
    const comparison = await compareTaskCheckpoint(project, compareId);
    if (!comparison) return ok(taskCheckpointText(comparison), null);
    const reportRel = `.fabdesk/task-checkpoints/comparisons/${comparison.checkpointId}-${comparison.currentRevision}.json`;
    await writeJson(await jailPath(project.dir, reportRel), comparison);
    return ok(taskCheckpointText(comparison), { ...compactTaskComparison(comparison), report: reportRel });
  },
});

export const v2DeliverTools = [render_view, board_export, board_revision] as const;
void stat;
