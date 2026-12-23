import { pcbOverlays, airwires, referenceLabels } from "./pcb-overlays";
import { runLiveDrc } from "./common";
import { snapshotProjectDependencies, assertProjectDependencies } from "../project-dependencies";
import { loadProjectParts } from "./common";
import { componentInventory } from "../component-identity";
import { partModelNotes } from "../part-models";
import { measureGlb, readSavedBoardModels, withModelCache, stockModelCacheRoot } from "@fabdesk/kicad";
import { requiresComponentBody, hasSwitchFootprints, assemblyPreview, assemblyGlb, assemblySvg } from "@fabdesk/kicad";
import { renderRootCircuitPreview } from "../schematic-circuit-preview";
import { boardPreviewLayers } from "@fabdesk/kicad";
import { assemblyBody, BOARD_LAYERS_PATH, BoardLayers } from "@fabdesk/protocol";
import { expectedPcbSource } from "../pcb-output";
import { renderMemberSchematicPreview } from "../member-schematic-preview";
/** Render toolset: schematic/PCB images, GLB, and product videos. */
import { createHash } from "node:crypto";
import { AssemblyBoardModelRevision, BoardModelRevision, BOARD_MODEL_REVISION_PATH, PCB_PREVIEW_REVISION_PATH } from "@fabdesk/protocol";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { z } from "zod/v4";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import {
  extractSpecs,
  renderProductVideo,
  VIDEO_ASPECTS,
  VIDEO_BACKGROUNDS,
  VIDEO_FORMATS,
  VIDEO_PRESETS,
  VIDEO_RESOLUTIONS,
} from "@fabdesk/product-video";
import { PROJECT_FILES, ensureDir, exists, jailPath, writeAtomic, writeJson } from "../fs";
import { ToolError, defineTool } from "../registry";
import { fileUrl, loadNetlist, ok, p, requireBoard, requireKicad, requireSchematic } from "./common";
import { pcbPreviewFileHash, recordPcbPreviewRevision } from "../pcb-preview-revision";
import { rowPoints } from "./spatial";
import { boardPreviewCli, pcbModelReadiness, renderPcbDisplay } from "./pcb-display";

export const render_pcb_readiness = defineTool({
  name: "render_pcb_readiness",
  assemblyWide: true,
  toolset: "render",
  title: "Check PCB model setup",
  description:
    "Check the selected boards' saving versions against the local KiCad exporter and suggest an installed compatible version. Does not edit files or settings; export remains the final compatibility check.",
  inputSchema: { boardPaths: z.array(z.string()).min(1).max(64) },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  handler: ({ boardPaths }, ctx) => pcbModelReadiness(ctx, boardPaths),
});

/** Display caches are project-owned and never replace a canonical/member model receipt. */
export const render_pcb_display = defineTool({
  name: "render_pcb_display",
  toolset: "render",
  assemblyWide: true,
  title: "Display a selected PCB model",
  description: "Create an isolated display model for an explicit project-relative PCB path and captured PCB revision. Does not infer assembly membership, replace the saved board model, edit sources, or verify physical fit.",
  inputSchema: {
    boardPath: z.string().min(1),
    expectedPcbRevision: z.string().regex(/^[a-f0-9]{64}$/),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  longRunning: true,
  handler: ({ boardPath, expectedPcbRevision }, ctx) => renderPcbDisplay(ctx, boardPath, expectedPcbRevision),
});

async function fileRevision(
  path: string,
): Promise<{ sha256: string; bytes: number; mtime: string }> {
  const [data, metadata] = await Promise.all([readFile(path), stat(path)]);
  return {
    sha256: createHash("sha256").update(data).digest("hex"),
    bytes: data.byteLength,
    mtime: metadata.mtime.toISOString(),
  };
}

export const render_schematic_svg = defineTool({
  name: "render_schematic_svg",
  boardScoped: true,
  toolset: "render",
  title: "Render schematic",
  description:
    "Export schematic SVG previews. Single-board projects also receive PNG pixels. Assembly members require expectedHierarchyRevision from schematic_inspect and publish all captured sheets with a source-qualified receipt; maxWidth only affects single-board PNGs.",
  inputSchema: {
    automaticPreview: z.literal(true).optional().describe("Keep bounded working history for the automatic schematic viewer"),
    expectedHierarchyRevision: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Required for an assembly member: aggregate revision from its saved schematic inspection"),
    circuit: z.boolean().default(false).describe("Working circuit view: omit paper framing and fit actual circuit geometry, preserving native sources and document exports."),
    maxWidth: z.number().int().min(320).max(4096).default(1600),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
    idempotentHint: true,
  },
  longRunning: true,
  handler: async ({ maxWidth, expectedHierarchyRevision, circuit, automaticPreview }, ctx) => {
    if (ctx.board) return renderMemberSchematicPreview(ctx, expectedHierarchyRevision, circuit, automaticPreview);
    await requireSchematic(ctx.requireProject());
    return renderRootCircuitPreview(ctx, maxWidth, expectedHierarchyRevision, circuit, automaticPreview);
  },
});

export const render_pcb_svg = defineTool({
  name: "render_pcb_svg",
  boardScoped: true,
  toolset: "render",
  title: "Render PCB SVG",
  description: "Render board.kicad_pcb copper, silkscreen, and edge cuts to renders/pcb.svg.",
  inputSchema: { expectedSourceSha256: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Captured saved PCB hash; reject if a queued preview would render newer bytes") },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
    idempotentHint: true,
  },
  longRunning: true,
  handler: async ({ expectedSourceSha256 }, ctx) => {
    const project = ctx.requireProject();
    const cli = await requireKicad(ctx);
    const board = await requireBoard(project);
    const output = await jailPath(project.dir, `${PROJECT_FILES.renders}/pcb.svg`);
    await jailPath(project.dir, PCB_PREVIEW_REVISION_PATH);
    ctx.progress(0.2, "exporting svg");
    const dependencies = await snapshotProjectDependencies(project.dir);
    const sourceBytes = await readFile(board);
    const sourceRevision = createHash("sha256").update(sourceBytes).digest("hex");
    if (expectedSourceSha256 && sourceRevision !== expectedSourceSha256) throw new ToolError("PCB changed before preview rendering. Review the latest source and try again.", "precondition");
    const scratch = await mkdtemp(join(tmpdir(), "fabplane-pcb-preview-"));
    try {
      // Render immutable input; a live edit cannot mix source revisions in one SVG.
      const snapshot = join(scratch, "board.kicad_pcb");
      const svg = join(scratch, "pcb.svg");
      await writeFile(snapshot, sourceBytes);
      await ctx.services.kicad.exportPcbSvg(cli, { board: snapshot, output: svg, signal: ctx.signal });
      if (await pcbPreviewFileHash(board) !== sourceRevision) {
        throw new ToolError("PCB changed while rendering. Review the saved board and render the preview again.", "precondition");
      }
      const overlay = assemblyPreview(sourceBytes.toString("utf8"));
      const artifactBytes = Buffer.from(assemblySvg(await readFile(svg, "utf8"), overlay));
      // A queued/exporting member must retain its original source ownership and output jail.
      await jailPath(project.dir, `${PROJECT_FILES.renders}/pcb.svg`);
      await jailPath(project.dir, PCB_PREVIEW_REVISION_PATH);
      await ctx.runInScope?.(async () => {});
      await assertProjectDependencies(project.dir, dependencies);
      await writeAtomic(output, artifactBytes);
      await recordPcbPreviewRevision(project.dir, sourceRevision, createHash("sha256").update(artifactBytes).digest("hex"), dependencies);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    ctx.progress(1, "done");
    const url = fileUrl(output);
    return ok(
      `Rendered PCB to ${PROJECT_FILES.renders}/pcb.svg. Browser URL: ${url}`,
      { path: output, url, fileUrl: url },
      { images: [{ path: output, mime: "image/svg+xml" }] },
    );
  },
});

export const render_board_layers = defineTool({
  name: "render_board_layers", boardScoped: true, toolset: "render",
  title: "Prepare board layers",
  description: "Prepare all enabled copper, mask, paste, silkscreen and outline layers for the board viewer.",
  inputSchema: { expectedSourceSha256: z.string().regex(/^[a-f0-9]{64}$/) },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  longRunning: true,
  handler: async ({ expectedSourceSha256 }, ctx) => {
    const project = ctx.requireProject(), board = await requireBoard(project);
    const bytes = await readFile(board), hash = createHash("sha256").update(bytes).digest("hex");
    const cli = await boardPreviewCli(ctx, bytes.toString("utf8"));
    if (hash !== expectedSourceSha256) throw new ToolError("PCB changed before preparing layers.", "precondition");
    const names = boardPreviewLayers(bytes.toString("utf8"));
    if (!names.length || names.length > 64) throw new ToolError("PCB has no supported layer stack.", "precondition");
    const scratch = await mkdtemp(join(tmpdir(), "fabplane-board-layers-"));
    try {
      const snapshot = join(scratch, "board.kicad_pcb");
      await writeFile(snapshot, bytes);
      const layers = [];
      for (const [index, name] of names.entries()) {
        ctx.signal.throwIfAborted();
        ctx.progress(index / names.length, `Preparing ${name}`);
        const output = join(scratch, `${index}.svg`);
        await ctx.services.kicad.exportPcbSvg(cli, { board: snapshot, output, layers: [name], signal: ctx.signal });
        layers.push({ name, svg: await readFile(output, "utf8") });
      }
      if (await pcbPreviewFileHash(board) !== hash) throw new ToolError("PCB changed while preparing layers. Previous preview kept.", "precondition");
      await ctx.runInScope?.(async () => {});
      const output = await jailPath(project.dir, BOARD_LAYERS_PATH);
      ctx.signal.throwIfAborted();
      await writeAtomic(output, JSON.stringify(BoardLayers.parse({ version: 1, sourceSha256: hash, layers })));
      return ok("Board layers ready", { path: output });
    } finally { await rm(scratch, { recursive: true, force: true }); }
  },
});

export const render_glb = defineTool({
  name: "render_glb",
  boardScoped: true,
  toolset: "render",
  title: "Export 3D GLB",
  description:
    "Export a 3D model (GLB) of the KiCad board to renders/board.glb. Reuses existing models and caches exact missing official KiCad models. Requires kicad-cli and board.kicad_pcb.",
  inputSchema: {
    expectedSourceSha256: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Required for an assembly member: hash of its inspected saved PCB"),
    completeLocalPreview: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Digest of the local preview to enrich with missing components"),
    localModelsOnly: z.boolean().optional().describe("Use local and cached models for a network-free preview"),
    boardPath: z.string().optional(),
    expectedPcbRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
    idempotentHint: true,
  },
  longRunning: true,
  handler: async (args, ctx) => withModelCache(stockModelCacheRoot(), async () => {
    const { expectedSourceSha256 } = args;
    if (((args.localModelsOnly || args.completeLocalPreview) && (args.boardPath || args.expectedPcbRevision)) || (args.localModelsOnly && args.completeLocalPreview))
      throw new ToolError("Choose either a local board preview, its completion, or an explicit board-path export.", "invalid_args");
    if (args.boardPath || args.expectedPcbRevision) {
      if (!args.boardPath || !args.expectedPcbRevision)
        throw new ToolError("Provide both boardPath and expectedPcbRevision.", "invalid_args");
      return renderPcbDisplay(ctx, args.boardPath, args.expectedPcbRevision);
    }
    const project = ctx.requireProject();
    if (ctx.board && !expectedSourceSha256) throw new ToolError("Inspect the selected member PCB and provide expectedSourceSha256 before exporting its model.", "precondition");
    const board = await requireBoard(project);
    const cli = await boardPreviewCli(ctx, await readFile(board, "utf8"));
    const output = await jailPath(project.dir, `${PROJECT_FILES.renders}/board.glb`);
    const receiptPath = await jailPath(project.dir, BOARD_MODEL_REVISION_PATH);
    const source = await readFile(board);
    const sourceSha256 = createHash("sha256").update(source).digest("hex");
    const text = source.toString("utf8");
    const switches = hasSwitchFootprints(text);
    let overlay = assemblyPreview(text);
    if (expectedSourceSha256 && sourceSha256 !== expectedSourceSha256) throw new ToolError("The saved PCB changed since inspection. Inspect the selected source again before exporting its model.", "precondition");
    // The editable PCB is copied to the root during import. Its project-relative
    // component models still belong to the explicitly selected repository directory.
    const imported = !ctx.board ? project.manifest().importedBoard : undefined;
    const modelProjectDir = imported ? dirname(await jailPath(project.dir, imported.path)) : project.dir;
    if (!(await stat(modelProjectDir).catch(() => null))?.isDirectory()) throw new ToolError("The imported board's component-model directory is missing. Restore that source folder before exporting the model.", "precondition");
    ctx.progress(0.1, "preparing component models");
    const active = new Map<string,string>();
    const reportModel = (ref:string, part?:string, source?:string, stage?:string)=>{
      if (part) {
        const refs = ref.split(", ");
        const label = refs.length > 5 ? refs.slice(0, 5).join(", ") + " +" + (refs.length - 5) : ref;
        active.set(ref, [stage, label.slice(0, 64), part.slice(0, 56), source]
          .map(value => value?.replaceAll(" · ", " ")).join(" · ").replace(/[\r\n]/g, " "));
      } else if (!active.delete(ref)) return;
      ctx.progress(0.14,active.size ? "3D models\n"+[...active.values()].join("\n") : "preparing component models");
    };
    const accessories = ctx.board || imported ? [] : (await loadProjectParts(project).catch(()=>null))?.parts ?? [];
    const inventory = await componentInventory(project.dir,text).catch(()=>null);
    const identities = new Map(inventory?.report.parts.filter(p=>!p.issues.length).map(p=>[p.ref,p]));
    const prepared = await ctx.services.kicad.prepareModels(cli, { board, modelProjectDir, identities, accessories, reportModel, signal: ctx.signal, allowOffline: true, preview: true, localOnly: !!args.localModelsOnly, deferAlignment: !!args.localModelsOnly });
    if (await pcbPreviewFileHash(board) !== sourceSha256) throw new ToolError("PCB changed while preparing component models; retry the latest saved board.", "precondition");
    const dependencies = await snapshotProjectDependencies(project.dir);
    if(inventory && inventory.report.revision!==(await componentInventory(project.dir,text)).report.revision)
      throw new ToolError("Component assignments changed. Refresh the board.","precondition");
    if (args.completeLocalPreview) {
      const raw = await readFile(receiptPath, "utf8").then(text => JSON.parse(text)).catch(() => null);
      const receipt = (ctx.board ? AssemblyBoardModelRevision : BoardModelRevision).safeParse(raw);
      const owner = AssemblyBoardModelRevision.safeParse(raw);
      const sameScope = ctx.board ? owner.success && owner.data.boardSource.projectId === project.id &&
        owner.data.boardSource.sourceId === ctx.board.sourceId && owner.data.boardSource.manifestSha256 === ctx.board.manifestSha256 : !owner.success;
      if (!prepared.partModels && sameScope && receipt.success && receipt.data.assemblyPreviewVersion === 15 && receipt.data.pendingModels && receipt.data.sourceSha256 === sourceSha256 &&
        receipt.data.artifactSha256 === args.completeLocalPreview && receipt.data.dependencySnapshot?.revision === dependencies.revision &&
        await pcbPreviewFileHash(output) === args.completeLocalPreview) {
        // No new geometry (offline, or exact models unavailable). Keep the local GLB and camera.
        await ctx.runInScope?.(async () => {});
        ctx.signal.throwIfAborted();
        await jailPath(project.dir, BOARD_MODEL_REVISION_PATH);
        if (await pcbPreviewFileHash(board) !== sourceSha256)
          throw new ToolError("PCB changed while checking available models.", "precondition");
        const warnings = [...(receipt.data.warnings ?? []).filter(note => !note.includes(": stock model is not available locally (") && !note.includes(": could not fetch ")), ...prepared.warnings];
        await writeJson(receiptPath, { ...receipt.data, warnings: [...new Set(warnings)], pendingModels: prepared.pendingModels || undefined });
        return ok("Kept the existing preview with available component models.", { path: output, warnings });
      }
    }
    ctx.progress(0.2, "exporting glb");
    const modelProjectDirectory = relative(project.dir, modelProjectDir).split(sep).join("/");
    const scratch = await mkdtemp(join(tmpdir(), "fabplane-board-model-"));
    let res: { fused: boolean; warnings: string[] };
    let measured: { loaded: number; unavailable: Array<{ ref: string; status: string }>; loadVerification: "measured" } | undefined;
    try {
      // Keep the source in its real project so relative component models/project variables
      // resolve normally. Only publish a newly written export, after rechecking saved PCB bytes.
      const temporary = join(scratch, "board.glb");
      const gaps = prepared.warnings.some(w => w.includes("no 3D model is assigned") || w.includes("stock model"));
      // The preview can include substitutions. Measure the saved board independently,
      // in its own scratch space, while KiCad exports the interactive preview.
      // Settle both before cleanup, including when either command fails.
      const measureSaved = async () => ctx.services.kicad.measureMechanical(cli, {
        board, projectDir: modelProjectDir, scratchDir: scratch, signal: ctx.signal,
      });
      const [preview, coverage] = await Promise.allSettled([
        ctx.services.kicad.exportGlb(cli, { board, output: temporary, ...(prepared.partModels ? { partModels: prepared.partModels } : {}), ...(gaps || prepared.partModels || switches || accessories.length || overlay.assemblies.length ? { mechanical: true } : {}), ...(modelProjectDirectory ? { modelProjectDir } : {}), signal: ctx.signal }),
        args.localModelsOnly && !prepared.pendingModels ? measureSaved() : undefined,
      ] as const);
      if (preview.status === "rejected") throw preview.reason;
      res = preview.value;
      const native = await readFile(temporary);
      const parts = partModelNotes(prepared.partModels, prepared.partModels ? measureGlb(native).roots : [], text);
      res.warnings.push(...parts.warnings);
      overlay = assemblyPreview(text, [...res.warnings, ...prepared.warnings], parts.loaded, accessories);
      if(!inventory)res.warnings.push("Component assignments unavailable. Check the project files before relying on this preview.");
      res.warnings.push(...prepared.warnings);
      if (await pcbPreviewFileHash(board) !== sourceSha256)
        throw new ToolError("PCB changed while exporting the model. The previous model was kept; review the saved PCB and try again.", "precondition");
      if (!(args.localModelsOnly && prepared.pendingModels)) {
        try {
          if (coverage.status === "rejected") throw coverage.reason;
          const mechanical = coverage.value ?? await measureSaved();
          if (mechanical.source.pcbRevision !== sourceSha256) throw new ToolError("Mechanical coverage does not match the saved PCB", "precondition");
          const entries = mechanical["footprints"];
          if (!Array.isArray(entries)) throw new Error("Mechanical report has no per-footprint geometry");
          const fitted = (entries as Array<{ ref: string | null; footprint?: string; dnp: boolean; status: string; models: Array<{ load: { status: string } }> }>).filter(requiresComponentBody);
          const loaded = fitted.filter(entry => entry.models.some(model => model.load.status === "loaded"));
          measured = { loaded: loaded.length, unavailable: fitted.filter(entry => !loaded.includes(entry)).map(entry => ({ ref: entry.ref ?? "(unreferenced)", status: entry.status })), loadVerification: "measured" };
        } catch (error) {
          if (ctx.signal.aborted || error instanceof ToolError) throw error;
          res.warnings.push(`Component geometry coverage unavailable: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (await pcbPreviewFileHash(board) !== sourceSha256) throw new ToolError("PCB changed during model coverage measurement", "precondition");
      const bytes = await assemblyGlb(native, overlay, prepared.partModels);
      res.warnings.push(...overlay.warnings);
      if (prepared.partModels || overlay.assemblies.length) {
        try {
          const refs = new Set(readSavedBoardModels(text).flatMap(fp => fp.ref ? [fp.ref] : []));
          const bodies = measureGlb(bytes).roots.flatMap(({ name, bounds }) => {
            const body = assemblyBody(name, refs, overlay.mates.get(name));
            return body && bounds ? [{ ...body, bounds }] : [];
          });
          // Surface checks run in the viewer. Expose candidate interferences to
          // tool callers too, including when nobody opens the readiness panel.
          let remaining = 100000, warnings = 0;
          scan: for (const a of bodies) {
            if (!a.accessory) continue;
            for (const b of bodies) {
              if (--remaining < 0 || warnings >= 20) {
                res.warnings.push("Assembly clearance scan incomplete. Check mechanical fit.");
                break scan;
              }
              if (a === b || (b.accessory && a.label >= b.label) ||
                  a.owners.some(ref => b.owners.includes(ref))) continue;
              const l = a.bounds, r = b.bounds;
              if (Math.min(Math.min(l.maxX,r.maxX)-Math.max(l.minX,r.minX),
                Math.min(l.maxY,r.maxY)-Math.max(l.minY,r.minY),
                Math.min(l.maxZ,r.maxZ)-Math.max(l.minZ,r.minZ)) <= .02) continue;
              res.warnings.push("Possible assembly collision: " + a.label + " / " + b.label + ". Bounds overlap. Check mechanical fit.");
              warnings++;
            }
          }
        } catch {
          res.warnings.push("Could not verify assembly clearance. Check mechanical fit.");
        }
      }
      const receipt = (ctx.board ? AssemblyBoardModelRevision : BoardModelRevision).parse({ contract: "fabplane.board-model-revision.v1", source: "board.kicad_pcb", artifact: "renders/board.glb", ledLensVersion: 1, assemblyPreviewVersion: 15, sourceSha256, artifactSha256: createHash("sha256").update(bytes).digest("hex"), generatedAt: new Date().toISOString(), dependencies: "unverified", dependencySnapshot: dependencies, ...(prepared.pendingModels ? { pendingModels: prepared.pendingModels } : {}), warnings: res.warnings, ...(modelProjectDirectory ? { modelProjectDirectory } : {}), ...(ctx.board ? { boardSource: { projectId: project.id, ...ctx.board } } : {}) });
      await jailPath(project.dir, `${PROJECT_FILES.renders}/board.glb`);
      await jailPath(project.dir, BOARD_MODEL_REVISION_PATH);
      await ctx.runInScope?.(async () => {});
      ctx.signal.throwIfAborted();
      await assertProjectDependencies(project.dir, dependencies);
      await writeAtomic(output, bytes);
      await writeJson(receiptPath, receipt);
    } finally { await rm(scratch, { recursive: true, force: true }); }
    ctx.progress(1, "done");
    let modelCoverage: { total: number; declared: number; missing: string[]; loadVerification: "unverified" | "measured"; loaded?: number; unavailable?: Array<{ ref: string; status: string }>; warnings: string[] } | { status: "unavailable"; reason: string };
    try {
      const footprints = readSavedBoardModels(await readFile(board, "utf8")).filter(requiresComponentBody);
      const missing = footprints.filter(fp => !fp.models.length).map(fp => fp.ref ?? "(unreferenced)");
      modelCoverage = { total: footprints.length, declared: footprints.length - missing.length, missing, loadVerification: "unverified", ...(measured ?? {}), warnings: res.warnings };
    } catch (error) { modelCoverage = { status: "unavailable", reason: error instanceof Error ? error.message : String(error) }; }
    const coverageText = "total" in modelCoverage ? `Declared models: ${modelCoverage.declared}/${modelCoverage.total} footprints; missing: ${modelCoverage.missing.join(", ") || "none"}. ${modelCoverage.loadVerification === "measured" ? `Loaded component geometry: ${modelCoverage.loaded}/${modelCoverage.total}. Unavailable: ${modelCoverage.unavailable?.map(entry => `${entry.ref} (${entry.status})`).join(", ") || "none"}.` : "Model loading is unverified; review exporter warnings."}` : `Model coverage unavailable: ${modelCoverage.reason}`;
    const url = fileUrl(output);
    return ok(
      `Exported ${PROJECT_FILES.renders}/board.glb. ${prepared.partModels ? "Coverage below refers to the saved board before preview substitutions. " : ""}${coverageText}${res.fused ? " (fused shapes)" : ""}. Browser URL: ${url}${res.warnings.length ? `\nWarnings:\n${res.warnings.map((w) => `- ${w}`).join("\n")}` : ""}`,
      { path: output, url, fileUrl: url, ...res, modelCoverage },
    );
  }),
});

const ViewRegion = z.object({
  minX: z.number().finite(),
  minY: z.number().finite(),
  maxX: z.number().finite(),
  maxY: z.number().finite(),
});

export const render_view = defineTool({
  name: "render_view",
  toolset: "render",
  title: "Render a focused design view",
  description:
    "Render the saved schematic or an auto-fitted/cropped PCB view. PCB views can highlight component references and nets and return inline PNG pixels bound to the source revision.",
  inputSchema: {
    document: z.enum(["schematic", "pcb"]).default("pcb"),
    region: ViewRegion.optional().describe(
      "PCB crop rectangle in millimetres; omitted auto-fits the board",
    ),
    layers: z
      .array(z.string().min(1))
      .min(1)
      .max(32)
      .optional()
      .describe("KiCad layers; defaults to copper, silkscreen, and Edge.Cuts"),
    overlays: pcbOverlays,
    highlightReferences: z.array(z.string().min(1)).max(100).optional(),
    highlightNets: z.array(z.string().min(1)).max(100).optional(),
    maxWidth: z.number().int().min(320).max(4096).default(1600),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
    idempotentHint: true,
  },
  longRunning: true,
  handler: async (
    { document, region, layers, overlays, highlightReferences, highlightNets, maxWidth },
    ctx,
  ) => {
    if (document === "schematic") {
      if (overlays?.length || region || layers?.length || highlightReferences?.length || highlightNets?.length)
        throw new ToolError(
          "schematic crop/layers/highlight is not available yet; render the complete schematic",
          "invalid_args",
        );
      return render_schematic_svg.handler({ maxWidth, circuit: false }, ctx);
    }
    if (region && (region.maxX <= region.minX || region.maxY <= region.minY))
      throw new ToolError(
        "region max coordinates must be greater than min coordinates",
        "invalid_args",
      );
    const project = ctx.requireProject();
    const cli = await requireKicad(ctx);
    const board = await requireBoard(project);
    const dependencies = await snapshotProjectDependencies(project.dir);
    const before = await fileRevision(board);
    await ensureDir(p(project, PROJECT_FILES.renders));
    const rawPath = p(project, PROJECT_FILES.renders, "pcb-view-source.svg");
    ctx.progress(0.2, "exporting svg");
    const plotted = overlays?.includes("courtyards")
      ? [...new Set([...(layers ?? ["F.Cu", "B.Cu", "F.SilkS", "B.SilkS", "Edge.Cuts"]), "F.CrtYd", "B.CrtYd"])]
      : layers;
    await ctx.services.kicad.exportPcbSvg(cli, {
      board,
      output: rawPath,
      ...(plotted ? { layers: plotted } : {}),
      signal: ctx.signal,
    });
    const [boardGeometry, footprintGeometry, components, pads, tracks, vias] = await Promise.all([
      ctx.services.design.query(project.dir, "board_geometry"),
      ctx.services.design.query(project.dir, "footprint_geometry"),
      ctx.services.design.query(project.dir, "components"),
      ctx.services.design.query(project.dir, "pads"),
      ctx.services.design.query(project.dir, "tracks"),
      ctx.services.design.query(project.dir, "vias"),
    ]);
    const autoPoints = [...boardGeometry, ...footprintGeometry, ...components, ...pads].flatMap(
      rowPoints,
    );
    let svg = await readFile(rawPath, "utf8");
    const svgViewBox = parseSvgViewBox(svg);
    const fitted = region ?? svgViewBox ?? boundsWithMargin(autoPoints, 2);
    if (region || (!svgViewBox && fitted)) {
      const target = region ?? fitted!;
      const width = target.maxX - target.minX,
        height = target.maxY - target.minY;
      svg = svg
        .replace(/width="[^"]+"\s+height="[^"]+"/, `width="${width}mm" height="${height}mm"`)
        .replace(/viewBox="[^"]+"/, `viewBox="${target.minX} ${target.minY} ${width} ${height}"`);
    }
    const refs = new Set((highlightReferences ?? []).map((value) => value.toLowerCase()));
    const nets = new Set((highlightNets ?? []).map((value) => value.toLowerCase()));
    const overlayRows = [
      ...components.filter((row) =>
        refs.has(String(row["ref"] ?? row["reference"] ?? "").toLowerCase()),
      ),
      ...pads.filter(
        (row) =>
          refs.has(String(row["component"] ?? "").toLowerCase()) ||
          nets.has(String(row["net"] ?? "").toLowerCase()),
      ),
      ...tracks.filter((row) => nets.has(String(row["net"] ?? "").toLowerCase())),
      ...vias.filter((row) => nets.has(String(row["net"] ?? "").toLowerCase())),
    ];
    const overlay = overlayRows.map(highlightShape).filter(Boolean).join("\n");
    if (overlay)
      svg = svg.replace(
        "</svg>",
        `<g id="fabdesk-highlights" fill="none" stroke="#00e5ff" stroke-width="0.45" stroke-opacity="0.95">\n${overlay}\n</g>\n</svg>`,
      );
    if (overlays?.length) {
      const additions: string[] = [];
      if (overlays.includes("ratsnest")) {
        const report = await runLiveDrc(ctx, cli, {
          board, outFile: p(project, PROJECT_FILES.renders, "pcb-view-drc.json"),
          parity: false, refill: true, signal: ctx.signal,
        });
        additions.push(airwires(report.unconnected));
      }
      if (overlays.includes("refdes")) additions.push(referenceLabels(await readFile(board, "utf8")));
      svg = svg.replace("</svg>", () => additions.join("\n") + "</svg>");
    }
    const svgPath = p(project, PROJECT_FILES.renders, "pcb-view.svg");
    const pngPath = p(project, PROJECT_FILES.renders, "pcb-view.png");
    await Bun.write(svgPath, svg);
    const raster = await ctx.services.kicad.rasterizeSvg(Buffer.from(svg), { maxWidth });
    await Bun.write(pngPath, raster.png);
    const after = await fileRevision(board);
    if (after.sha256 !== before.sha256) {
      await Promise.all([svgPath, pngPath].map((path) => rm(path, { force: true })));
      throw new ToolError("PCB changed during rendering", "precondition");
    }
    await assertProjectDependencies(project.dir, dependencies);
    let canonicalPreview: { path: string; sourceSha256: string } | undefined;
    if (!overlays?.length && !region && !layers?.length && !highlightReferences?.length && !highlightNets?.length) {
      const canonical = await jailPath(project.dir, "renders/pcb.svg");
      await jailPath(project.dir, PCB_PREVIEW_REVISION_PATH);
      await writeAtomic(canonical, svg);
      await recordPcbPreviewRevision(project.dir, before.sha256, createHash("sha256").update(svg).digest("hex"), dependencies);
      canonicalPreview = { path: canonical, sourceSha256: before.sha256 };
    }
    ctx.progress(1, "done");
    return ok(
      `Rendered focused PCB view at revision ${before.sha256}.`,
      {
        path: svgPath,
        pngPath,
        width: raster.width,
        height: raster.height,
        region: fitted,
        layers: layers ?? null,
        highlighted: overlayRows.length,
        pcbRevision: before,
        ...(canonicalPreview ? { canonicalPreview } : {}),
      },
      { images: [{ path: pngPath, mime: "image/png", requiredInline: true }] },
    );
  },
});

function parseSvgViewBox(svg: string): z.infer<typeof ViewRegion> | undefined {
  const match = /viewBox="\s*([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s*"/.exec(
    svg,
  );
  if (!match) return undefined;
  const minX = Number(match[1]),
    minY = Number(match[2]),
    width = Number(match[3]),
    height = Number(match[4]);
  if (![minX, minY, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return undefined;
  return { minX, minY, maxX: minX + width, maxY: minY + height };
}

function boundsWithMargin(
  points: Array<{ x: number; y: number }>,
  margin: number,
): z.infer<typeof ViewRegion> | undefined {
  if (!points.length) return undefined;
  return {
    minX: Math.min(...points.map((point) => point.x)) - margin,
    minY: Math.min(...points.map((point) => point.y)) - margin,
    maxX: Math.max(...points.map((point) => point.x)) + margin,
    maxY: Math.max(...points.map((point) => point.y)) + margin,
  };
}

function highlightShape(row: Record<string, unknown>): string {
  const points = rowPoints(row);
  if (!points.length) return "";
  if (points.length >= 2) {
    const [start, end] = points;
    return `<line x1="${start!.x}" y1="${start!.y}" x2="${end!.x}" y2="${end!.y}" />`;
  }
  const point = points[0]!;
  const radius = Math.max(0.8, Number(row["diameter"] ?? row["width"] ?? 1) / 2 + 0.5);
  return `<circle cx="${point.x}" cy="${point.y}" r="${radius}" />`;
}

const activeMemberVideos = new Set<string>();

export const render_product_video = defineTool({
  name: "render_product_video",
  boardScoped: true,
  toolset: "render",
  title: "Make a product video",
  description:
    "Render a short product video of the project's 3D scene (board GLB plus enclosure/mechanical meshes when present) for design reviews, customer updates and launch pages. Presets: orbit, explode (exploded → assembled), flip (top/bottom), push_in, review (title + orbit + flip + assemble + specs). Writes exports/product-video.mp4 / .webm / .gif plus a poster PNG. MP4 and WebM need ffmpeg on PATH (or FABDESK_FFMPEG); GIF is always produced. If renders/board.glb is missing, exports it first when a board exists.",
  inputSchema: {
    expectedSourceSha256: expectedPcbSource,
    preset: z.enum(VIDEO_PRESETS).default("review"),
    durationSec: z.number().min(2).max(20).default(6),
    resolution: z.enum(VIDEO_RESOLUTIONS).default("720p"),
    aspect: z.enum(VIDEO_ASPECTS).default("landscape"),
    background: z.enum(VIDEO_BACKGROUNDS).default("light"),
    captions: z.boolean().default(true),
    formats: z.array(z.enum(VIDEO_FORMATS)).min(1).default(["mp4", "webm", "gif"]),
    fps: z.number().int().min(8).max(30).default(24),
    width: z.number().int().min(64).max(1920).optional().describe("Override frame width (CI / preview)"),
    height: z.number().int().min(64).max(1920).optional().describe("Override frame height (CI / preview)"),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
    idempotentHint: true,
  },
  longRunning: true,
  handler: async (args, ctx) => {
    const project = ctx.requireProject();
    if (ctx.board) {
      if (activeMemberVideos.has(project.dir)) throw new ToolError("A video export is already running for this source. Wait for it to finish.", "precondition");
      activeMemberVideos.add(project.dir);
      try {
      if (!args.expectedSourceSha256) throw new ToolError("Inspect the selected saved PCB before making a video.", "precondition");
      const board = await requireBoard(project), sourceHash = await pcbPreviewFileHash(board);
      if (sourceHash !== args.expectedSourceSha256) throw new ToolError("PCB changed before video generation. Recheck this source.", "precondition");
      const modelPath = await jailPath(project.dir, "renders/board.glb"), receiptPath = await jailPath(project.dir, BOARD_MODEL_REVISION_PATH);
      let receipt: unknown; try { receipt = JSON.parse(await readFile(receiptPath, "utf8")); } catch { receipt = null; }
      const parsed = AssemblyBoardModelRevision.safeParse(receipt);
      const current = parsed.success && parsed.data.boardSource.projectId === project.id && parsed.data.boardSource.sourceId === ctx.board.sourceId && parsed.data.boardSource.manifestSha256 === ctx.board.manifestSha256 && parsed.data.sourceSha256 === sourceHash && await exists(modelPath) && await pcbPreviewFileHash(modelPath) === parsed.data.artifactSha256;
      if (!current) await render_glb.handler({ expectedSourceSha256: sourceHash }, { ...ctx, progress: (fraction, note) => ctx.progress(fraction * .1, note) });
      const model = await readFile(modelPath), modelHash = createHash("sha256").update(model).digest("hex");
      const scratch = await mkdtemp(join(tmpdir(), "fabplane-member-video-"));
      try {
        // A board video contains this source's board only; unrelated meshes and parent metadata are not inferred.
        await ensureDir(join(scratch, "renders")); await writeFile(join(scratch, "renders/board.glb"), model);
        const { width, height, ...options } = args;
        const result = await renderProductVideo({ ...options, ...(width ? { width } : {}), ...(height ? { height } : {}), projectDir: scratch, outputDir: join(scratch, "exports"), specs: extractSpecs({ name: project.name }), signal: ctx.signal, progress: (fraction, note) => ctx.progress(.1 + fraction * .85, note) });
        const paths = [...Object.values(result.files).filter((path): path is string => !!path), result.poster, result.manifest];
        const recorded = JSON.parse(await readFile(result.manifest, "utf8")) as Record<string, unknown>;
        recorded.boardSource = { projectId: project.id, ...ctx.board };
        await writeFile(result.manifest, JSON.stringify(recorded, null, 2) + "\n");
        const publications = await Promise.all(paths.map(async path => ({ target: await jailPath(project.dir, path.slice(scratch.length + 1)), data: path === result.manifest ? Buffer.from((await readFile(path, "utf8")).replaceAll(scratch, project.dir)) : await readFile(path) })));
        const publish = async () => {
          ctx.signal.throwIfAborted();
          if (await pcbPreviewFileHash(board) !== sourceHash || await pcbPreviewFileHash(modelPath) !== modelHash) throw new ToolError("PCB or model changed while rendering. Previous videos were kept; review inputs and try again.", "precondition");
          for (const file of publications) await jailPath(project.dir, file.target);
          for (const file of publications) await writeAtomic(file.target, file.data);
        };
        await ctx.runInScope!(publish);
        const files = Object.fromEntries(Object.entries(result.files).map(([format, path]) => [format, path?.replace(scratch, project.dir)])), poster = result.poster.replace(scratch, project.dir);
        return ok(`Saved a ${args.preset} video of this board (${result.width}×${result.height}, ${result.frameCount} frames). Component-model dependencies and captions remain unverified.${result.skipped.length ? ` Skipped: ${result.skipped.map(item => `${item.format} (${item.reason})`).join("; ")}` : ""}`, { ...result, files, poster, manifest: result.manifest.replace(scratch, project.dir), url: fileUrl(files.mp4 ?? files.gif ?? poster) }, { images: [{ path: poster, mime: "image/png" }] });
      } finally { await rm(scratch, { recursive: true, force: true }); }
      } finally { activeMemberVideos.delete(project.dir); }
    }
    const boardGlb = p(project, PROJECT_FILES.renders, "board.glb");
    const board = p(project, PROJECT_FILES.boardPcb);
    if (await exists(board)) {
      // Reuse the guarded exporter and its source receipt. File timestamps cannot establish
      // whether an imported/restored PCB matches a saved model.
      let receipt: unknown;
      try {
        const text = await readFile(p(project, BOARD_MODEL_REVISION_PATH), "utf8");
        try { receipt = JSON.parse(text); } catch { receipt = null; }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const parsed = BoardModelRevision.safeParse(receipt);
      const current = parsed.success && await exists(boardGlb)
        && await pcbPreviewFileHash(board) === parsed.data.sourceSha256
        && await pcbPreviewFileHash(boardGlb) === parsed.data.artifactSha256;
      if (!current) {
        await render_glb.handler({}, { ...ctx, progress: (fraction, note) => ctx.progress(fraction * .1, note) });
      }
    }
    const manifest = project.manifest();
    let components: Array<{ ref: string; value: string; footprint?: string }> = [];
    try {
      const netlist = await loadNetlist(project);
      components = netlist.netlist.components.map((c) => ({
        ref: c.ref,
        value: c.value,
        ...(c.footprint ? { footprint: c.footprint } : {}),
      }));
    } catch {
      /* captions still work from the manifest */
    }
    const specs = extractSpecs({
      name: manifest.name,
      board: {
        ...(manifest.board.layers !== undefined ? { layers: manifest.board.layers } : {}),
        ...(manifest.board.widthMm !== undefined ? { widthMm: manifest.board.widthMm } : {}),
        ...(manifest.board.heightMm !== undefined ? { heightMm: manifest.board.heightMm } : {}),
      },
      components,
    });
    const outputDir = await ensureDir(p(project, PROJECT_FILES.exports));
    ctx.progress(0.1, "rendering frames");
    let result;
    try {
      result = await renderProductVideo({
        projectDir: project.dir,
        outputDir,
        preset: args.preset,
        durationSec: args.durationSec,
        fps: args.fps,
        resolution: args.resolution,
        aspect: args.aspect,
        background: args.background,
        captions: args.captions,
        formats: args.formats,
        specs,
        ...(args.width ? { width: args.width } : {}),
        ...(args.height ? { height: args.height } : {}),
        signal: ctx.signal,
        progress: (fraction, note) => ctx.progress(0.1 + fraction * 0.9, note),
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (message === "cancelled") throw new ToolError("cancelled", "cancelled");
      throw new ToolError(message, "precondition");
    }
    const files = Object.values(result.files).filter((path): path is string => Boolean(path));
    const urls = files.map(fileUrl);
    const skipNote = result.skipped.length
      ? `\nSkipped: ${result.skipped.map((s) => `${s.format} (${s.reason})`).join("; ")}`
      : "";
    const posterUrl = fileUrl(result.poster);
    return ok(
      `Wrote product video (${args.preset}, ${result.width}×${result.height}, ${result.frameCount} frames) to ${files.map((f) => f.slice(project.dir.length + 1)).join(", ") || "exports/"}.${skipNote}`,
      {
        ...result,
        url: result.files.mp4 ? fileUrl(result.files.mp4) : result.files.gif ? fileUrl(result.files.gif) : posterUrl,
        fileUrl: result.files.mp4 ? fileUrl(result.files.mp4) : result.files.gif ? fileUrl(result.files.gif) : posterUrl,
        urls,
      },
      {
        images: [
          { path: result.poster, mime: "image/png", requiredInline: true },
          ...(result.files.gif ? [{ path: result.files.gif, mime: "image/gif" }] : []),
        ],
      },
    );
  },
});

export const renderTools = [
  render_pcb_readiness,
  render_pcb_display,
  render_schematic_svg,
  render_pcb_svg,
  render_board_layers,
  render_view,
  render_glb,
  render_product_video,
];
