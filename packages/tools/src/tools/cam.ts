/**
 * CAM toolset: 3-axis milling from a project part to G-code, a toolpath preview, and a setup sheet.
 * G-code is written to project files for the operator to verify. It is never streamed to a machine.
 */
import { z } from "zod/v4";
import {
  CAM_SAFETY_BANNER,
  generateJob,
  jobFiles,
  loadJob,
  loadProfile,
  markStaleIfPartChanged,
  planJob,
  previewModel,
  previewPng,
  previewSvg,
  readText,
  setupMarkdown,
  setupPdf,
  writeBytes,
} from "../cam";
import { basename } from "node:path";
import { rm } from "node:fs/promises";
import { CAM_MACHINES, camMachine } from "@fabdesk/protocol";
import { findPcbInputs, PCB_JOBS_DIR, PcbMillSettingsPatch, resolvePcbSettings, safeId, writePcbMillJob } from "../cam";
import { jailPath } from "../fs";
import { defineTool, ToolError } from "../registry";
import { ok, p, requireBoard, requireKicad, table } from "./common";

const PartArg = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Part to mill: CAD part id (cad/parts/<id>.step), enclosure-lid, enclosure-base, fixture-plate, or a STEP path under the project.",
  );

const ControllerArg = z
  .enum(["grbl", "linuxcnc", "fanuc", "makera"])
  .optional()
  .describe("Target controller / post-processor. Stored on the project machine profile.");

const MaterialArg = z
  .string()
  .optional()
  .describe("Stock material: 6061, mild_steel, acrylic, wood, or POM. Stored on the profile.");

const StockArg = z
  .object({
    length: z.number().positive(),
    width: z.number().positive(),
    height: z.number().positive(),
  })
  .optional()
  .describe("Stock block size in mm (length × width × height).");

const inputPatch = {
  part: PartArg,
  controller: ControllerArg,
  material: MaterialArg,
  stockMm: StockArg,
  viseWidthMm: z.number().positive().optional().describe("Vise jaw width in mm (6 in ≈ 152)."),
  parallelsMm: z.number().nonnegative().optional().describe("Parallel height in mm."),
  workholdingNote: z.string().optional(),
  tabs: z.boolean().optional().describe("Leave tabs on the final profile. Default true."),
  machineName: z.string().optional(),
  machine: z
    .enum(CAM_MACHINES.map((m) => m.id) as [string, ...string[]])
    .optional()
    .describe("Machine profile (carvera_air): Makera post, spindle range and work-area check. Stored on the profile."),
};

function asToolError(e: unknown): never {
  if (e instanceof ToolError) throw e;
  const msg = e instanceof Error ? e.message : String(e);
  throw new ToolError(msg, "precondition");
}

function planInput(args: {
  part?: string | undefined;
  controller?: "grbl" | "linuxcnc" | "fanuc" | "makera" | undefined;
  machine?: string | undefined;
  material?: string | undefined;
  stockMm?: { length: number; width: number; height: number } | undefined;
  viseWidthMm?: number | undefined;
  parallelsMm?: number | undefined;
  workholdingNote?: string | undefined;
  tabs?: boolean | undefined;
  machineName?: string | undefined;
}) {
  return {
    ...(args.part ? { part: args.part } : {}),
    ...(args.controller ? { controller: args.controller } : {}),
    ...(args.material ? { material: args.material } : {}),
    ...(args.stockMm ? { stockMm: args.stockMm } : {}),
    ...(args.viseWidthMm !== undefined ? { viseWidthMm: args.viseWidthMm } : {}),
    ...(args.parallelsMm !== undefined ? { parallelsMm: args.parallelsMm } : {}),
    ...(args.workholdingNote ? { workholdingNote: args.workholdingNote } : {}),
    ...(args.tabs !== undefined ? { tabs: args.tabs } : {}),
    ...(args.machineName ? { machineName: args.machineName } : {}),
    ...(args.machine ? { machine: args.machine } : {}),
  };
}

export const cam_plan = defineTool({
  name: "cam_plan",
  toolset: "cam",
  title: "Plan 3-axis milling operations",
  description:
    "Recognise features on a mechanical part (top face, holes, pockets, slots, outer profile), pick cutters from the project tool library, compute conservative speeds/feeds for the stock material, and write an operation plan. Asks for missing essentials (controller, stock, workholding) and stores answers as a reusable machine/stock profile in cam/profile.json. G-code is labelled verify-before-running and is never sent to a machine. If the part changed since the last generate, the plan is marked stale so you can regenerate in the same turn.",
  inputSchema: inputPatch,
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  handler: async (args, ctx) => {
    const project = ctx.requireProject();
    try {
      const { plan, profile, solid } = await planJob(project.dir, planInput(args), ctx.services.cad);
      if (plan.missing.length) {
        return ok(
          [
            `Need ${plan.missing.join(", ")} before G-code.`,
            ...plan.questions,
            `Part: ${solid.name} (${solid.holes.length} holes, ${solid.pockets.length} pockets, ${solid.slots.length} slots).`,
            ...(solid.notes?.length ? [`Not recognized (left uncut): ${solid.notes.join("; ")}.`] : []),
            "Answers are stored in cam/profile.json and reused next time.",
          ].join("\n"),
          { plan, profile, missing: plan.missing, questions: plan.questions, safety: CAM_SAFETY_BANNER },
        );
      }
      const rows = plan.operations.map((o) => ({
        op: o.title,
        kind: o.kind,
        tool: `T${o.toolNumber}`,
        rpm: o.speeds.rpm,
        feed: o.speeds.feedMmMin,
        vc: o.speeds.surfaceMMin,
        fz: o.speeds.chipLoadMm,
      }));
      return ok(
        [
          plan.stale
            ? "Previous G-code is stale — the part changed. Call cam_generate to rewrite it."
            : `Planned ${plan.operations.length} operations for ${solid.name}.`,
          table(rows),
          `Tools: ${plan.toolsUsed.map((t) => `T${t.number} ${t.name}`).join("; ")}.`,
          `Profile: cam/profile.json (${profile.controller ?? "no controller"}, ${profile.stock?.material ?? "no stock"}).`,
          CAM_SAFETY_BANNER,
        ].join("\n"),
        { plan, profile, safety: CAM_SAFETY_BANNER },
      );
    } catch (e) {
      asToolError(e);
    }
  },
});

export const cam_generate = defineTool({
  name: "cam_generate",
  toolset: "cam",
  title: "Generate G-code and CAM outputs",
  description:
    "Write 3-axis G-code (.nc) for the planned operations, plus a toolpath preview and setup sheet, into cam/jobs/<part>/. Posts for grbl, linuxcnc, or fanuc. Regenerates in the same turn when the part is stale. The file is for the operator to verify on the machine — fabPlane never streams G-code to a controller.",
  inputSchema: inputPatch,
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  handler: async (args, ctx) => {
    const project = ctx.requireProject();
    try {
      const { job, plan, nc } = await generateJob(project.dir, planInput(args), ctx.services.cad);
      const lines = [
        job.sanity.ok
          ? `Wrote ${job.gcodeRel} (${nc.length} chars) for ${job.partName} — ${job.controller}, ${plan.operations.length} ops, ~${job.cycleMin} min.`
          : `Wrote ${job.gcodeRel} with sanity issues: ${job.sanity.issues.join("; ") || "see job.json"}.`,
        `Preview: ${job.previewSvgRel}, ${job.previewPngRel}. Setup: ${job.setupMdRel}.`,
        `Sanity: stock ${job.sanity.insideStock ? "ok" : "FAIL"}, gouge ${job.sanity.noGouge ? "ok" : "FAIL"}, rapids ${job.sanity.rapidsClear ? "ok" : "FAIL"} (${job.sanity.sampled} samples).`,
        CAM_SAFETY_BANNER,
      ];
      return ok(lines.join("\n"), {
        job,
        plan,
        files: {
          nc: p(project, job.gcodeRel),
          previewSvg: p(project, job.previewSvgRel),
          previewPng: p(project, job.previewPngRel),
          setupMd: p(project, job.setupMdRel),
        },
        safety: CAM_SAFETY_BANNER,
      });
    } catch (e) {
      asToolError(e);
    }
  },
});

export const cam_preview = defineTool({
  name: "cam_preview",
  toolset: "cam",
  title: "Toolpath preview",
  description:
    "Return the per-operation 3-axis toolpath preview (rapid vs feed) as SVG/PNG and structured lines for the desktop 3D view. Regenerates the snapshot if G-code exists. Never streams to a machine.",
  inputSchema: {
    part: PartArg,
    operation: z.string().optional().describe("Operation id to isolate (from cam_plan). Omit for all."),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  handler: async ({ part, operation }, ctx) => {
    const project = ctx.requireProject();
    try {
      const planned = await planJob(project.dir, { ...(part ? { part } : {}) }, ctx.services.cad);
      const files = jobFiles(planned.solid.id);
      const toolpathsRaw = await readText(project.dir, files.toolpaths);
      if (!toolpathsRaw) {
        return ok(
          "No toolpaths yet. Call cam_generate after cam_plan (and after filling controller, stock, workholding).",
          { missing: ["generate"], safety: CAM_SAFETY_BANNER },
        );
      }
      const parsed = JSON.parse(toolpathsRaw) as {
        paths: Parameters<typeof previewModel>[3];
        model?: ReturnType<typeof previewModel>;
      };
      const model =
        parsed.model ??
        previewModel(planned.solid, planned.plan.stock, planned.plan.operations, parsed.paths);
      const svg = previewSvg(model, operation);
      const png = previewPng(model, operation);
      await writeBytes(project.dir, files.previewSvg, svg);
      await writeBytes(project.dir, files.previewPng, png);
      const ops = operation ? model.operations.filter((o) => o.id === operation) : model.operations;
      return ok(
        `Preview for ${ops.map((o) => o.title).join(", ") || "all operations"} (${files.previewSvg}, ${files.previewPng}). ${CAM_SAFETY_BANNER}`,
        { model, files: { svg: files.previewSvg, png: files.previewPng }, safety: CAM_SAFETY_BANNER },
        { images: [{ path: p(project, files.previewPng), mime: "image/png" }] },
      );
    } catch (e) {
      asToolError(e);
    }
  },
});

export const cam_setup_sheet = defineTool({
  name: "cam_setup_sheet",
  toolset: "cam",
  title: "Write CAM setup sheet",
  description:
    "Write or refresh the setup sheet (Markdown and PDF) for a CAM job: stock, workholding, work zero, tool list, feeds/speeds, and estimated cycle time. Labelled verify-before-running.",
  inputSchema: { part: PartArg },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  handler: async ({ part }, ctx) => {
    const project = ctx.requireProject();
    try {
      const { plan, profile, solid } = await planJob(project.dir, { ...(part ? { part } : {}) }, ctx.services.cad);
      const job = await loadJob(project.dir, solid.id);
      if (!job) {
        return ok("No CAM job yet. Call cam_generate first.", { missing: ["generate"], safety: CAM_SAFETY_BANNER });
      }
      const stale = await markStaleIfPartChanged(project.dir, solid.id, ctx.services.cad);
      const current = stale ?? job;
      const md = setupMarkdown({
        solid,
        stock: plan.stock,
        profile,
        operations: plan.operations,
        tools: plan.toolsUsed,
        job: current,
      });
      const files = jobFiles(solid.id);
      await writeBytes(project.dir, files.setupMd, md);
      await writeBytes(project.dir, files.setupPdf, setupPdf(md, `CAM setup — ${solid.name}`));
      return ok(
        `${current.stale ? "STALE. " : ""}Setup sheet ${files.setupMd} (${formatList(profile)}). ${CAM_SAFETY_BANNER}`,
        { path: files.setupMd, pdf: files.setupPdf, stale: current.stale, safety: CAM_SAFETY_BANNER, markdown: md },
      );
    } catch (e) {
      asToolError(e);
    }
  },
});

function formatList(profile: Awaited<ReturnType<typeof loadProfile>>): string {
  return `${profile.controller ?? "no controller"}, ${profile.stock?.material ?? "no stock"}`;
}

const MachineArg = z
  .enum(CAM_MACHINES.map((m) => m.id) as [string, ...string[]])
  .default("carvera_air")
  .describe("Machine profile: carvera_air (Makera Carvera Air, 300 × 200 mm, manual tool change).");

export const cam_pcb_mill = defineTool({
  name: "cam_pcb_mill",
  toolset: "cam",
  title: "Mill a 2-layer PCB on a desktop CNC",
  description:
    "Turn the board's Gerber and Excellon files into Makera Carvera Air G-code for a 2-layer PCB: isolation routing of top and bottom copper (V-bit or end mill, depth, passes, overlap), drilling grouped by size with a tool table and manual tool-change pauses, via holes enlarged for copper rivets, registration pin holes on the flip axis with the bottom side mirrored, a tabbed board cutout, and optional auto-level probing. Writes one .nc per step, a top/bottom preview, and a setup sheet with the flip procedure under cam/pcb/<board>/. Uses inputDir when given, else exports Gerbers and drills from the project's board with KiCad. Every file starts with a verify-before-running banner; nothing is streamed to a machine.",
  inputSchema: {
    machine: MachineArg,
    inputDir: z.string().min(1).optional().describe("Project folder holding the Gerber and drill files (for example exports/cam/gerbers). Omit to export from the board."),
    pcb: z.string().min(1).optional().describe("Board file to export from when inputDir is omitted. Default: the project's board."),
    name: z.string().min(1).max(64).optional().describe("Job name (folder under cam/pcb/). Default: the board's file name."),
    settings: PcbMillSettingsPatch.optional().describe(
      "Isolation tool/depth/passes/overlap, drill bits, cutout tool and tabs, rivet sizes, registration pins, flip axis, blank thickness and margin, auto-level mode. A partial update: fields you send are merged over the job's saved settings; anything never set uses safe defaults.",
    ),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  handler: async (args, ctx) => {
    const project = ctx.requireProject();
    const machine = camMachine(args.machine);
    if (!machine) throw new ToolError(`Unknown machine "${args.machine}".`, "invalid_args");
    try {
      let inputAbs: string;
      let name = args.name;
      if (args.inputDir) {
        inputAbs = await jailPath(project.dir, args.inputDir);
        name ??= basename(inputAbs);
      } else {
        const board = args.pcb ? await jailPath(project.dir, args.pcb) : await requireBoard(project);
        name ??= basename(board).replace(/\.kicad_pcb$/, "");
        const cli = await requireKicad(ctx);
        inputAbs = p(project, PCB_JOBS_DIR, safeId(name), "inputs");
        await rm(inputAbs, { recursive: true, force: true });
        await ctx.services.kicad.exportGerbers(cli, { board, outDir: inputAbs, preset: "production", signal: ctx.signal });
        await ctx.services.kicad.exportDrill(cli, { board, outDir: inputAbs, signal: ctx.signal });
      }
      const previous = await readText(project.dir, `${PCB_JOBS_DIR}/${safeId(name)}/job.json`);
      const saved = previous ? (JSON.parse(previous) as { settings?: unknown }).settings : undefined;
      const settings = resolvePcbSettings(saved, args.settings);
      const { files, names } = await findPcbInputs(inputAbs);
      const { job, plan } = await writePcbMillJob(project.dir, files, names, settings, machine, name);
      const rows = job.files.map((f) => ({ file: f.name, side: f.side, tools: f.tools.map((t) => `T${t}`).join(" "), min: f.cycleMin, step: f.title }));
      return ok(
        [
          `${machine.label}: ${plan.doubleSided ? "2-layer" : "1-layer"} board ${plan.board.widthMm} × ${plan.board.heightMm} mm on a ${plan.placement.stockW} × ${plan.placement.stockH} mm blank. Wrote ${job.files.length} G-code file(s) to ${job.dir}/:`,
          table(rows),
          `Tools: ${plan.tools.map((t) => `T${t.number} ${t.name}`).join("; ")}.`,
          `Holes: ${plan.holes.filter((h) => h.rivet).length} via rivet hole(s), ${plan.holes.filter((h) => h.kind === "component").length} component, ${plan.holes.filter((h) => h.kind === "mounting").length} mounting, ${plan.registration.length} registration.`,
          `Setup sheet with the flip procedure: ${job.setupMdRel}. Preview: ${Object.values(job.previewRel).join(", ")}.`,
          job.sanity.ok ? "Sanity: all moves inside the blank; dialect checks pass." : `Sanity issues: ${job.sanity.issues.join("; ")}`,
          ...(plan.warnings.length ? ["Check before cutting:", ...plan.warnings.map((w) => `- ${w}`)] : []),
          CAM_SAFETY_BANNER,
        ].join("\n"),
        { job, machine, safety: CAM_SAFETY_BANNER },
      );
    } catch (e) {
      asToolError(e);
    }
  },
});

export const camTools = [cam_plan, cam_generate, cam_preview, cam_setup_sheet, cam_pcb_mill];
