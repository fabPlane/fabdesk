import { relativePlacement, planPlacement } from "./placement";
import { parseCopperCandidate } from "./copper-candidate";
/**
 * Fabdesk v2 PCB editing tools: `pcb_place`, `pcb_outline`, `pcb_copper`, `board_eco`, `board_silk`, `stackup_edit`, and `coil_generate`.
 * Flat, strictly typed schemas calling underlying KiCad IPC / board-workflow engines directly.
 */
import { placementSummary } from "@fabdesk/kicad";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { z } from "zod/v4";
import { edit, locateProject, parseBoard, silk } from "@fabdesk/board-workflow";
import { adoptCandidate, designFileHashes, locksApprovalDescription } from "../board-adopt";
import { runDurable } from "../durable";
import { PROJECT_FILES, jailPath, writeJson } from "../fs";
import { withMutationReceipt } from "../mutation-kernel";
import { defineTool, mutationInputObject, ToolError, type ToolContext } from "../registry";
import { copperChangeText, readCopper, recordRemoval } from "../routing-quality";
import { boardMemGiB, governor } from "../resources";
import { describeEditSetup, editSetupNeeded, prepareBoardForEdit } from "../tools/board-check";
import { runEditOutOfCore } from "../tools/board-edit";
import { ok, p, requireKicad, runLiveDrc } from "../tools/common";
import { applyNativeEdit, PcbGeometry } from "../tools/native-edit";
import { v2StackupTools } from "./stackup";

const Point = mutationInputObject({
  x: z.number().finite(),
  y: z.number().finite(),
});

const MUTATING = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false,
  idempotentHint: false,
} as const;

const NearTarget = z.union([z.string().min(1), Point]);
const changes = {
    id: z.string().regex(/^[A-Za-z0-9._-]+$/).max(80).optional().describe("Optional candidate folder label; auto-generated if omitted."),
    apply: z.boolean().default(true).describe("false = read-only impact preview; true = apply edit to candidate and prove with KiCad DRC."),
    adopt: z.boolean().default(false).describe("Adopt the candidate into the project board + schematics atomically over KiCad IPC."),
    repair: z.boolean().default(true).describe("Auto-reroute nets cut by the edit while preserving seed copper widths."),
    move: z
      .array(
        mutationInputObject({
          ref: z.string().min(1),
          x: z.number().finite().optional(),
          y: z.number().finite().optional(),
          rotation: z.number().finite().optional(),
          near: NearTarget.optional(),
          carry: z.array(z.string().min(1)).optional(),
          carryAuto: z.union([z.array(z.string().min(1)), z.boolean()]).optional(),
          anchor: z.boolean().optional(),
          clear: z.boolean().optional(),
          radius: z.number().positive().optional(),
          rotations: z.enum(["keep", "any"]).optional(),
          clearance: z.number().nonnegative().optional(),
          edge: z.number().nonnegative().optional(),
        }),
      )
      .optional(),
    swap: z
      .array(
        mutationInputObject({
          ref: z.string().min(1),
          value: z.string().optional(),
          footprint: z.string().min(3).optional(),
          side: z.enum(["F", "B"]).optional(),
          dnp: z.boolean().optional(),
          fields: z.record(z.string(), z.string()).optional(),
          heightMm: z.number().positive().optional(),
        }),
      )
      .optional(),
    add: z
      .array(
        mutationInputObject({
          ref: z.string().min(1),
          like: z.string().min(1).describe("Existing placed part reference to clone sheet/layout defaults from."),
          value: z.string().optional(),
          footprint: z.string().min(3).optional(),
          symbol: z.string().min(3).optional(),
          pins: z.record(z.string(), z.string()).describe("Pad number -> net name."),
          near: NearTarget.optional(),
          link: z.boolean().optional(),
          side: z.enum(["F", "B"]).optional(),
          rotation: z.number().finite().optional(),
          fields: z.record(z.string(), z.string()).optional(),
          heightMm: z.number().positive().optional(),
        }),
      )
      .optional(),
    remove: z.array(z.string().min(1)).optional(),
    reassignPins: z
      .array(
        mutationInputObject({
          ref: z.string().min(1),
          pad: z.string().min(1),
          net: z.string().min(1),
          tapWidthMm: z.number().positive().optional(),
        }),
      )
      .optional(),
    displace: mutationInputObject({
      radius: z.number().positive().optional(),
      clearance: z.number().nonnegative().optional(),
      padClearance: z.number().nonnegative().optional(),
      edge: z.number().nonnegative().optional(),
      rotations: z.enum(["keep", "any"]).optional(),
    }).optional(),
    resizeHole: mutationInputObject({
      ref: z.string().min(1),
      widthMm: z.number().positive(),
      heightMm: z.number().positive(),
      clearanceMm: z.number().nonnegative().optional(),
      keepout: z.boolean().optional(),
    }).optional(),
    replaceNewer: z.boolean().default(false).describe("Adopt candidate even if board.kicad_pcb changed since it was generated."),
    locksApproved: z.string().trim().min(1).optional(),
    pcb: z.string().min(1).optional(),
};
const changeInput = mutationInputObject(changes);
function applyChanges(args: z.output<typeof changeInput>, outerCtx: ToolContext, tool: "board_eco") {
  return runDurable(outerCtx, tool, async (ctx) => {
      const project = ctx.requireProject();
      const hasOps = Boolean(
        args.move?.length ||
          args.swap?.length ||
          args.add?.length ||
          args.remove?.length ||
          args.reassignPins?.length ||
          args.resizeHole,
      );
      if (!hasOps) {
        throw new ToolError(
          "Provide at least one ECO operation (move, swap, add, remove, reassignPins, or resizeHole).",
          "invalid_args",
        );
      }

      const cli = await requireKicad(ctx);
      const files = await locateProject(project.dir, args.pcb);
      const planId = args.id ?? `eco-${randomUUID().slice(0, 8)}`;
      const convertNear = (target: z.infer<typeof NearTarget> | undefined) =>
        target && typeof target === "object" ? [target.x, target.y] : target;

      // Read current poses for in-place rotation (`move: [{ ref, rotation }]`) and coordinate-only
      // moves (`move: [{ ref, x, y }]` without `rotation`) so existing footprint angles are preserved.
      const needsCurrentPose = Boolean(
        args.move?.some(
          (m) =>
            (m.x === undefined && m.y === undefined && m.near === undefined && m.rotation !== undefined) ||
            (m.x !== undefined && m.y !== undefined && m.rotation === undefined),
        ),
      );
      const currentFootprints = needsCurrentPose
        ? parseBoard(await readFile(files.pcb, "utf8")).footprints
        : null;

      const plan: Record<string, unknown> = {
        id: planId,
        ...(args.move?.length
          ? {
              move: args.move.map(({ x, y, rotation, near, carryAuto, ...rest }) => {
                if ((x !== undefined) !== (y !== undefined)) {
                  throw new ToolError(`move ${rest.ref}: provide both x and y when specifying coordinates.`, "invalid_args");
                }
                if (x === undefined && y === undefined && near === undefined) {
                  if (rotation === undefined) {
                    throw new ToolError(`move ${rest.ref}: provide x and y, rotation, or near.`, "invalid_args");
                  }
                  const fp = currentFootprints?.get(rest.ref);
                  if (!fp) {
                    throw new ToolError(`move ${rest.ref}: footprint not found on ${relative(project.dir, files.pcb)}.`, "not_found");
                  }
                  return {
                    ...rest,
                    to: [fp.x, fp.y, rotation],
                    ...(carryAuto !== undefined ? { carry_auto: carryAuto } : {}),
                  };
                }
                const preservedRot = rotation ?? currentFootprints?.get(rest.ref)?.rot ?? 0;
                return {
                  ...rest,
                  ...(x !== undefined && y !== undefined ? { to: [x, y, preservedRot] } : {}),
                  ...(near !== undefined ? { near: convertNear(near) } : {}),
                  ...(carryAuto !== undefined ? { carry_auto: carryAuto } : {}),
                };
              }),
            }
          : {}),
        ...(args.swap?.length
          ? {
              swap: args.swap.map(({ heightMm, ...rest }) => ({
                ...rest,
                ...(heightMm !== undefined ? { height_mm: heightMm } : {}),
              })),
            }
          : {}),
        ...(args.add?.length
          ? {
              add: args.add.map(({ near, rotation, heightMm, ...rest }) => ({
                ...rest,
                ...(near !== undefined ? { near: convertNear(near) } : {}),
                ...(rotation !== undefined ? { rot: rotation } : {}),
                ...(heightMm !== undefined ? { height_mm: heightMm } : {}),
              })),
            }
          : {}),
        ...(args.remove?.length ? { remove: args.remove } : {}),
        ...(args.reassignPins?.length
          ? {
              net: args.reassignPins.map((entry) => ({
                pin: `${entry.ref}.${entry.pad}`,
                to: entry.net,
                ...(entry.tapWidthMm !== undefined ? { tap_width: entry.tapWidthMm } : {}),
              })),
            }
          : {}),
        ...(args.displace
          ? {
              displace: {
                ...(args.displace.radius !== undefined ? { radius: args.displace.radius } : {}),
                ...(args.displace.clearance !== undefined ? { clearance: args.displace.clearance } : {}),
                ...(args.displace.padClearance !== undefined ? { pad_clearance: args.displace.padClearance } : {}),
                ...(args.displace.edge !== undefined ? { edge: args.displace.edge } : {}),
                ...(args.displace.rotations !== undefined ? { rotations: args.displace.rotations } : {}),
              },
            }
          : {}),
        ...(args.resizeHole
          ? {
              hole: {
                ref: args.resizeHole.ref,
                size_mm: [args.resizeHole.widthMm, args.resizeHole.heightMm],
                ...(args.resizeHole.clearanceMm !== undefined ? { clearance_mm: args.resizeHole.clearanceMm } : {}),
                ...(args.resizeHole.keepout !== undefined ? { keepout: args.resizeHole.keepout } : {}),
              },
            }
          : {}),
      };

      const mode: edit.EditMode = args.apply ? "full" : "impact";
      const setup = (await editSetupNeeded(project.dir, mode, args.pcb, args.adopt))
        ? await prepareBoardForEdit(ctx, cli, project.dir, args.pcb, args.locksApproved)
        : null;

      const result = await runEditOutOfCore(
        ctx,
        {
          projectDir: project.dir,
          plan,
          mode,
          ...(args.apply && !args.repair ? { skipRepair: true } : {}),
          ...(args.pcb ? { pcb: args.pcb } : {}),
        },
        cli,
      );

      const candidatePcbPath = result.candidate
        ? isAbsolute(result.candidate.pcb)
          ? result.candidate.pcb
          : join(result.candidate.dir, result.candidate.pcb)
        : null;

      const ecoPassed =
        !result.stop &&
        (result.proof ? result.proof.pass === true : !/^FAIL\b/i.test(result.verdict));

      let adoption: Awaited<ReturnType<typeof adoptCandidate>> | null = null;
      let adoptionSkippedReason: string | null = null;
      if (args.apply && args.adopt && candidatePcbPath) {
        if (ecoPassed) {
          adoption = await adoptCandidate(ctx, {
            candidate: candidatePcbPath,
            board: relative(project.dir, files.pcb),
            reason: `ECO ${planId}`,
            ...(args.replaceNewer ? { replaceNewer: true } : {}),
            replaceNewerArg: "replaceNewer",
            ...(args.locksApproved ? { locks_approved: args.locksApproved } : {}),
          });
        } else {
          adoptionSkippedReason = `Candidate not adopted because ECO verification did not pass (${result.verdict || result.stage}).`;
        }
      }

      const lines = [
        ...(setup ? describeEditSetup(setup) : []),
        `ECO ${planId} (${args.apply ? "applied" : "impact"}): ${result.verdict || result.stage}`,
        ...(result.repair?.note ? [`Repair: ${result.repair.note}`] : []),
        ...(candidatePcbPath ? [`Candidate: ${relative(project.dir, candidatePcbPath)}`] : []),
        ...(adoption ? [adoption.text] : []),
        ...(adoptionSkippedReason ? [adoptionSkippedReason] : []),
      ];

      return ok(lines.join("\n"), {
        planId: result.planId,
        stage: result.stage,
        verdict: result.verdict,
        stop: result.stop ?? null,
        candidate: result.candidate && candidatePcbPath
          ? {
              dir: relative(project.dir, result.candidate.dir),
              pcb: relative(project.dir, candidatePcbPath),
            }
          : null,
        repair: result.repair ?? null,
        ...(adoption ? { adoption: adoption.data } : {}),
        ...(adoptionSkippedReason ? { adoptionSkipped: adoptionSkippedReason } : {}),
      });
    });
}

export const pcb_place = defineTool({
  name: "pcb_place",
  boardScoped: true,
  toolset: "core",
  title: "Place PCB footprints",
  description:
    "Move, rotate, flip, lock/unlock, or reposition reference fields of PCB footprints at exact mm coordinates. Reports stale/shorted copper; pass staleCopper='remove' to strip stale fan-out in the same atomic transaction (recording removed copper widths). Pass geometry=true for post-save courtyard overlap and Edge.Cuts overshoot facts. Locked footprints require explicit lock=false.",
  inputSchema: {
    relative: z.array(relativePlacement).min(1).max(500).optional().describe("Ordered near, grid, align, or decoupling operations instead of absolute placements."),
    placements: z
      .array(
        mutationInputObject({
          reference: z.string().min(1),
          position: Point.optional(),
          rotation: z.number().finite().optional(),
          flip: z.boolean().optional(),
          lock: z.boolean().optional(),
          referenceField: mutationInputObject({
            visible: z.boolean().optional(),
            position: Point.optional(),
            sizeMm: z.number().positive().max(5).optional(),
          }).optional(),
        }),
      )
      .min(1)
      .max(500).optional(),
    geometry: z
      .boolean()
      .default(false)
      .describe("Report saved courtyard overlaps and Edge.Cuts overshoot (axis-aligned mm boxes)."),
    expectedSourceSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    locksApproved: z.string().trim().min(1).optional().describe(locksApprovalDescription),
    staleCopper: z.enum(["keep", "remove"]).default("keep"),
  },
  annotations: { ...MUTATING, idempotentHint: true },
  handler: async ({ placements, relative: plans, staleCopper, expectedSourceSha256, geometry, locksApproved }, ctx) => {
    if (ctx.board && !expectedSourceSha256) {
      throw new ToolError(
        "Assembly member placement requires expectedSourceSha256 from pcb_inspect.",
        "precondition",
      );
    }
    const project = ctx.requireProject();
    if (plans) {
      if (placements) throw new ToolError("Choose relative or placements.", "invalid_args");
      const text = await readFile(p(project, PROJECT_FILES.boardPcb), "utf8");
      expectedSourceSha256 ??= createHash("sha256").update(text).digest("hex");
      placements = planPlacement(text, plans);
      geometry = true;
    }
    if (!placements) throw new ToolError("Provide placements or relative.", "invalid_args");
    const copperBefore = staleCopper === "remove" ? await readCopper(project.dir) : null;
    const result = await ctx.services.design.placeFootprints(project.dir, placements, {
      staleCopper,
      ...(locksApproved ? { locksApproved } : {}),
      ...(expectedSourceSha256 ? { expectedSourceSha256 } : {}),
    });
    const removedFacts =
      copperBefore && result.removedCopper
        ? await recordRemoval(project.dir, copperBefore, await readCopper(project.dir))
        : null;

    const lines: string[] = [
      result.missing.length
        ? `Placement blocked; unknown references: ${result.missing.join(", ")}.`
        : `Placed ${result.moved.length} footprint(s) (PCB rev ${result.revision}): ${result.moved.join(", ") || "unchanged"}.`,
    ];
    const staleEntries = Object.entries(result.staleCopper ?? {});
    for (const [ref, report] of staleEntries) {
      lines.push(
        `${ref}: ${report.staleCount} stale copper item(s) on ${report.nets.length} net(s); ${report.shortedCount} touch other-net pads.`,
      );
    }
    if (staleEntries.length > 0 && staleCopper === "keep") {
      lines.push(
        `Displaced copper was kept (staleCopper="keep"). Pass staleCopper="remove" on pcb_place or ripConflicting=true on board_route before rerouting.`,
      );
    }
    if (result.removedCopper) {
      lines.push(
        `Removed ${result.removedCopper.ids.length} stale copper item(s) on net(s): ${result.removedCopper.nets.join(", ") || "none"}.`,
      );
    }
    if (removedFacts) {
      lines.push(copperChangeText(removedFacts));
    }

    let spatial;
    if (geometry && !result.missing.length) {
      try {
        spatial = {
          ...placementSummary(await readFile(p(project, PROJECT_FILES.boardPcb), "utf8")),
          staleCount: new Set(staleEntries.flatMap(([, r]) => r.stale.map(item => item.id))).size,
          shortedCount: new Set(staleEntries.flatMap(([, r]) => r.shorted.map(item => item.id))).size,
        };
        lines.push("Courtyard box overlaps: " + spatial.overlaps.length + ". Outside Edge.Cuts (" + spatial.edgeCuts + "): " + spatial.outside.length + ".");
        for (const hit of spatial.overlaps.slice(0, 20))
          lines.push(hit.refs.join(" / ") + " overlap: " + hit.xMm + " × " + hit.yMm + " mm.");
        for (const hit of spatial.outside.slice(0, 20))
          lines.push(hit.ref + " extends outside by " + hit.overshootMm + " mm.");
        if (spatial.skippedNoCourtyard?.length)
          lines.push("Footprints without courtyard (not overlap-checked): " + spatial.skippedNoCourtyard.slice(0, 20).join(", ") + (spatial.skippedNoCourtyard.length > 20 ? ` (+${spatial.skippedNoCourtyard.length - 20} more)` : "") + ".");
      } catch (error) {
        lines.push("Placement saved. Geometry unavailable: " + String(error));
      }
    }
    return {
      text: lines.join("\n"),
      json: { ...result, ...(spatial ? { geometry: spatial } : {}), ...(removedFacts ? { removedCopperFacts: removedFacts } : {}) },
      isError: result.missing.length > 0,
    };
  },
});

export const board_eco = defineTool({
  name: "board_eco",
  toolset: "core",
  title: "Apply coordinated schematic+PCB ECO on routed board",
  description:
    "Run a coordinated schematic+PCB ECO candidate on a routed board: move with carry/displace, swap value/footprint/side, add/remove part, reassignPins, or resizeHole (NPTH mounting hole). apply=false previews impact; apply=true builds a KiCad-DRC-verified candidate (with optional repair); adopt=true commits atomically.",
  inputSchema: changes,
  longRunning: true,
  annotations: MUTATING,
  handler: async (args, ctx) => applyChanges(args, ctx, "board_eco"),
});

export const pcb_outline = defineTool({
  name: "pcb_outline",
  boardScoped: true,
  toolset: "core",
  title: "Define or resize PCB outline",
  description:
    "Create/replace Edge.Cuts outline (rectangle via widthMm/heightMm + optional origin, or polygon via points), OR resize an existing rectangular outline in-place by passing edgeIds (1 or 4 unique IDs from pcb_inspect kinds=['outline']) with widthMm, heightMm, and expectedSourceSha256.",
  inputSchema: {
    widthMm: z.number().positive().max(1000).optional(),
    heightMm: z.number().positive().max(1000).optional(),
    origin: Point.optional().describe("Rectangle origin in mm; default (0, 0)."),
    points: z.array(Point).min(3).max(100).optional().describe("Polygon vertices in mm."),
    replace: z.boolean().default(false).describe("Replace an existing outline when defining a new one."),
    edgeIds: z
      .array(z.string().min(1).max(100))
      .min(1)
      .max(4)
      .optional()
      .describe("1 rectangle or 4 segment edge IDs from pcb_inspect to resize in-place preserving IDs."),
    expectedSourceSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  },
  annotations: { ...MUTATING, idempotentHint: true },
  handler: async (args, ctx) => {
    const project = ctx.requireProject();
    if (args.edgeIds) {
      if (
        !args.widthMm ||
        !args.heightMm ||
        !args.expectedSourceSha256 ||
        ![1, 4].includes(args.edgeIds.length) ||
        new Set(args.edgeIds).size !== args.edgeIds.length
      ) {
        throw new ToolError(
          "Resizing an outline requires 1 or 4 unique edgeIds, widthMm, heightMm, and expectedSourceSha256.",
          "invalid_args",
        );
      }
      const res = await ctx.services.design.resizeBoardOutline(project.dir, {
        edgeIds: args.edgeIds,
        widthMm: args.widthMm,
        heightMm: args.heightMm,
        expectedSourceSha256: args.expectedSourceSha256,
      });
      return ok(
        `Resized PCB outline to ${args.widthMm} x ${args.heightMm} mm at (${res.bounds.minX}, ${res.bounds.minY}) mm; edge IDs, footprints, and copper preserved.`,
        res,
      );
    }

    if (!args.points && !(args.widthMm && args.heightMm)) {
      throw new ToolError("Provide points (polygon) or both widthMm and heightMm (rectangle).", "invalid_args");
    }
    if (args.points && args.origin) {
      throw new ToolError("origin applies only to widthMm/heightMm rectangles, not points.", "invalid_args");
    }
    const x = args.origin?.x ?? 0;
    const y = args.origin?.y ?? 0;
    const outline = args.points ?? [
      { x, y },
      { x: x + args.widthMm!, y },
      { x: x + args.widthMm!, y: y + args.heightMm! },
      { x, y: y + args.heightMm! },
    ];
    const res = await ctx.services.design.defineBoardOutline(
      project.dir,
      outline,
      args.replace,
      args.expectedSourceSha256 ? { expectedSourceSha256: args.expectedSourceSha256 } : undefined,
    );
    return ok(
      `Saved PCB outline (rev ${res.revision}): ${res.created} segment(s) created, ${res.replaced} replaced.`,
      res,
    );
  },
});

export const pcb_copper = defineTool({
  name: "pcb_copper",
  boardScoped: true,
  toolset: "core",
  title: "Atomically edit PCB copper, zones, keepouts, and graphics",
  description:
    "Atomically apply tracks (endpoints accept {x,y} mm or {reference,pad}), vias, copper zones, keepouts, texts, graphics, item deletions, named-net removal/replacement, or KiCad-verified dangling stub cleanup with automatic rollback on failure. Optional checkDrc runs project-severity DRC with refilled zones (isError=false on findings).",
  inputSchema: {
    expectedPcbRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    tracks: PcbGeometry.shape.tracks,
    vias: PcbGeometry.shape.vias,
    zones: PcbGeometry.shape.zones,
    keepouts: PcbGeometry.shape.keepouts,
    mountingHoleKeepouts: PcbGeometry.shape.mountingHoleKeepouts,
    texts: PcbGeometry.shape.texts,
    graphics: PcbGeometry.shape.graphics,
    locksApproved: z.string().trim().min(1).optional().describe(locksApprovalDescription),
    deleteItemIds: PcbGeometry.shape.deleteItemIds,
    removeNets: z.array(z.string().min(1)).max(500).optional(),
    commitRemovalOnly: z
      .boolean()
      .default(false)
      .describe("Required when removing nets without replacement tracks/vias."),
    candidateFile: z
      .string()
      .min(1)
      .optional()
      .describe("Project JSON {tracks?, vias?, paths?, expectedPcbRevision?}. Path = {net,layer,width,points:[\"J1.1\",[x,y],\"U1.2\"]}."),
    cleanDanglingNets: z
      .array(z.string().min(1))
      .max(200)
      .optional()
      .describe("Remove dangling stubs on these nets after edits if no opens or DRC errors are added."),
    checkDrc: z
      .boolean()
      .default(false)
      .describe("Run refilled-zone project DRC after save (reports/copper-drc.json)."),
  },
  annotations: MUTATING,
  handler: async (
    {
      expectedPcbRevision,
      tracks,
      vias,
      zones,
      keepouts,
      mountingHoleKeepouts,
      texts,
      graphics,
      deleteItemIds,
      locksApproved,
      removeNets,
      commitRemovalOnly,
      candidateFile,
      cleanDanglingNets,
      checkDrc,
    },
    ctx,
  ) => {
    const project = ctx.requireProject();
    if (candidateFile && (tracks?.length || vias?.length)) {
      throw new ToolError("candidateFile cannot be combined with inline tracks or vias.", "invalid_args");
    }

    let fileTracks = tracks;
    let fileVias = vias;
    if (candidateFile) {
      const path = await jailPath(project.dir, candidateFile);
      const st = await stat(path).catch(() => null);
      if (!st?.isFile()) throw new ToolError(`Copper candidate not found: ${candidateFile}`, "not_found");
      if (st.size > 5_000_000) throw new ToolError(`Copper candidate exceeds 5 MB: ${candidateFile}`, "invalid_args");
      let raw: unknown;
      try {
        raw = JSON.parse(await readFile(path, "utf8"));
      } catch (error) {
        throw new ToolError(
          `Invalid JSON in ${candidateFile}: ${error instanceof Error ? error.message : String(error)}`,
          "invalid_args",
        );
      }
      const parsed = parseCopperCandidate(raw);
      if (expectedPcbRevision && parsed.expectedPcbRevision && expectedPcbRevision !== parsed.expectedPcbRevision)
        throw new ToolError("The candidate and request name different PCB revisions.", "invalid_args");
      expectedPcbRevision ??= parsed.expectedPcbRevision;
      fileTracks = parsed.tracks;
      fileVias = parsed.vias;
    }

    if (removeNets?.length && !commitRemovalOnly) {
      const replacements = new Set([...(fileTracks ?? []), ...(fileVias ?? [])].map(item => item.net));
      const missing = removeNets.filter(net => !replacements.has(net));
      if (missing.length) throw new ToolError(
        `No named replacement for ${missing.join(", ")}. Specify net on replacement tracks or vias, or set commitRemovalOnly=true for intentional removal.`,
        "precondition",
      );
    }

    const hasGeometry = Boolean(
      fileTracks?.length ||
        fileVias?.length ||
        zones?.length ||
        keepouts?.length ||
        mountingHoleKeepouts?.length ||
        texts?.length ||
        graphics?.length ||
        deleteItemIds?.length,
    );

    if (!hasGeometry && !removeNets?.length && !cleanDanglingNets?.length) {
      throw new ToolError("Supply at least one edit (tracks, vias, zones, keepouts, texts, graphics, deleteItemIds, removeNets, or cleanDanglingNets).", "invalid_args");
    }

    let result =
      hasGeometry || removeNets?.length
        ? await applyNativeEdit(
            {
              mode: "apply",
              ...(locksApproved ? { locksApproved } : {}),
              ...(expectedPcbRevision ? { expectedPcbRevision } : {}),
              ...(hasGeometry
                ? {
                    geometry: {
                      ...(fileTracks ? { tracks: fileTracks } : {}),
                      ...(fileVias ? { vias: fileVias } : {}),
                      ...(zones ? { zones } : {}),
                      ...(keepouts ? { keepouts } : {}),
                      ...(mountingHoleKeepouts ? { mountingHoleKeepouts } : {}),
                      ...(texts ? { texts } : {}),
                      ...(graphics ? { graphics } : {}),
                      ...(deleteItemIds ? { deleteItemIds } : {}),
                    },
                  }
                : {}),
              ...(removeNets ? { removeCopperNets: removeNets } : {}),
            },
            ctx,
          )
        : ok("No geometry mutations requested before dangling cleanup.", {});

    let cleanupSummary: { removed: number; kept: Array<{ uuid: string; net: string; reason: string }> } | undefined;
    if (cleanDanglingNets?.length) {
      const cli = await requireKicad(ctx);
      const boardPath = p(project, PROJECT_FILES.boardPcb);
      const beforeBytes = await readFile(boardPath);
      if (!hasGeometry && !removeNets?.length && expectedPcbRevision) {
        const currentSha = createHash("sha256").update(beforeBytes).digest("hex");
        if (currentSha !== expectedPcbRevision) {
          throw new ToolError(
            `board.kicad_pcb changed on disk (expected ${expectedPcbRevision}, found ${currentSha}); re-inspect before cleaning dangling copper.`,
            "precondition",
          );
        }
      }
      const beforeText = beforeBytes.toString("utf8");
      const scratch = await mkdtemp(join(tmpdir(), "fabdesk-v2-clean-"));
      try {
        // Copy sibling project/rule files so KiCad evaluates dangling cleanup against real rules/exclusions.
        for (const ext of ["kicad_pro", "kicad_dru"]) {
          const sibling = boardPath.replace(/\.kicad_pcb$/i, `.${ext}`);
          const info = await lstat(sibling).catch(() => null);
          if (info?.isFile()) {
            await copyFile(sibling, join(scratch, `board.${ext}`));
          }
        }
        const measureDrc = async (text: string): Promise<edit.NativeDrc> => {
          const tempBoard = join(scratch, "board.kicad_pcb");
          const tempOut = join(scratch, "drc.json");
          await writeFile(tempBoard, text, "utf8");
          await runLiveDrc(ctx, cli, {
            board: tempBoard,
            outFile: tempOut,
            parity: false,
            refill: true,
            includeDangling: true,
            signal: ctx.signal,
          });
          return JSON.parse(await readFile(tempOut, "utf8")) as edit.NativeDrc;
        };
        const empty: edit.NativeDrc = { violations: [], unconnected_items: [] };
        const cleaned = await edit.nativeCleanup(
          beforeText,
          beforeText,
          new Set(cleanDanglingNets),
          empty,
          measureDrc,
        );
        if (cleaned.text !== beforeText) {
          const cleanedFile = join(scratch, "cleaned.kicad_pcb");
          await writeFile(cleanedFile, cleaned.text, "utf8");
          await adoptCandidate(ctx, {
            candidate: cleanedFile,
            ...(locksApproved ? { locks_approved: locksApproved } : {}),
            board: PROJECT_FILES.boardPcb,
            reason: `clean dangling copper on ${cleanDanglingNets.join(", ")}`,
          });
        }
        cleanupSummary = {
          removed: cleaned.text === beforeText ? 0 : Math.max(1, cleaned.removed),
          kept: cleaned.kept,
        };
        result = ok(
          `${result.text ?? ""}\nDangling cleanup (${cleanDanglingNets.join(", ")}): removed ${cleanupSummary.removed} item(s), kept ${cleanupSummary.kept.length}.`.trim(),
          { ...(typeof result.json === "object" && result.json ? result.json : {}), danglingCleanup: cleanupSummary },
        );
      } finally {
        await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    if (checkDrc) {
      const cli = await requireKicad(ctx);
      const boardPath = p(project, PROJECT_FILES.boardPcb);
      const outFile = await jailPath(project.dir, `${PROJECT_FILES.reports}/copper-drc.json`);
      const drc = await runLiveDrc(ctx, cli, {
        board: boardPath,
        outFile,
        severity: "project",
        refill: true,
        parity: false,
        signal: ctx.signal,
      });
      await writeJson(outFile, drc);
      return {
        text: `${result.text ?? ""}\nPost-edit DRC (project severity, zones refilled): ${drc.counts.errors} errors, ${drc.counts.warnings} warnings, ${drc.counts.unconnected} unconnected. Report: reports/copper-drc.json`.trim(),
        json: {
          ...(typeof result.json === "object" && result.json ? result.json : {}),
          ...(candidateFile ? { candidateFile } : {}),
          ...(result.json && typeof result.json === "object" && "validation" in result.json
            ? { validation: { structural: true, designChecksRun: true, schematicParity: false } }
            : {}),
          drc: {
            counts: drc.counts,
            violations: drc.violations.slice(0, 30),
            unconnected: drc.unconnected.slice(0, 30),
            reportPath: `${PROJECT_FILES.reports}/copper-drc.json`,
          },
        },
        isError: false,
      };
    }

    return result;
  },
});

export const board_silk = defineTool({
  name: "board_silk",
  toolset: "core",
  title: "Check, place, or render silkscreen labels",
  description:
    "Check every reference designator against exposed copper, silk, part bodies, and board edges; solve clean label placements onto a candidate (optionally adopting via KiCad IPC when only labels changed); or render silk-over-copper images. Writes full details to .fabdesk/v2-silk/ and returns bounded summary.",
  inputSchema: {
    action: z.enum(["check", "place", "show"]).default("check"),
    pcb: z.string().min(1).optional(),
    dryRun: z.boolean().default(false),
    adopt: z.boolean().default(false),
    replaceNewer: z.boolean().default(false).describe("Adopt candidate even if board.kicad_pcb changed since it was generated."),
    locksApproved: z.string().trim().min(1).optional(),
    reason: z.string().max(300).default("silkscreen labels placed"),
    heightsMm: z.array(z.number().positive()).min(1).max(8).optional(),
    strokeMm: z.number().positive().optional(),
    minHeightMm: z.number().positive().optional(),
    minStrokeMm: z.number().positive().optional(),
    clearancesMm: mutationInputObject({
      copper: z.number().nonnegative().optional(),
      silk: z.number().nonnegative().optional(),
      label: z.number().nonnegative().optional(),
      edge: z.number().nonnegative().optional(),
      body: z.number().nonnegative().optional(),
    }).optional(),
    mode: z.enum(["fix", "all"]).optional(),
    texts: z.enum(["keep", "move"]).optional(),
    skipRefs: z.array(z.string().min(1)).optional(),
    keepRefs: z.array(z.string().min(1)).optional(),
    hideRefs: z.array(z.string().min(1)).optional(),
    insideOkRefs: z.array(z.string().min(1)).optional(),
    maxGapMm: z.number().nonnegative().optional(),
    side: z.enum(["F", "B", "both"]).default("both"),
    dpi: z.number().int().min(100).max(1200).default(400),
    limit: z.number().int().min(1).default(30).describe("Max silkscreen issues returned inline (clamped to 200)."),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: false,
  },
  longRunning: true,
  handler: (args, outerCtx) =>
    runDurable(outerCtx, "board_silk", async (ctx) => {
      const project = ctx.requireProject();
      const files = await locateProject(project.dir, args.pcb);
      const cli = await requireKicad(ctx);
      const work = await jailPath(project.dir, `.fabdesk/v2-silk/${args.action}-${randomUUID().slice(0, 8)}`);
      await mkdir(work, { recursive: true });

      const planOverrides: Record<string, unknown> = {
        ...(args.heightsMm ? { heights: args.heightsMm } : {}),
        ...(args.strokeMm !== undefined ? { stroke: args.strokeMm } : {}),
        ...(args.minHeightMm !== undefined ? { min_height: args.minHeightMm } : {}),
        ...(args.minStrokeMm !== undefined ? { min_stroke: args.minStrokeMm } : {}),
        ...(args.clearancesMm ? { clear: args.clearancesMm } : {}),
        ...(args.mode ? { mode: args.mode } : {}),
        ...(args.texts ? { texts: args.texts } : {}),
        ...(args.skipRefs ? { skip: args.skipRefs } : {}),
        ...(args.keepRefs ? { keep: args.keepRefs } : {}),
        ...(args.hideRefs ? { hide: args.hideRefs } : {}),
        ...(args.insideOkRefs ? { inside_ok: args.insideOkRefs } : {}),
        ...(args.maxGapMm !== undefined ? { max_gap: args.maxGapMm } : {}),
      };
      const { plan } = await silk.projectSilkPlan(
        files.pro,
        Object.keys(planOverrides).length ? (planOverrides as Partial<silk.Plan>) : undefined,
      );

      const job = await governor().admit({
        cls: "light",
        label: `board_silk ${args.action}`,
        paths: [files.pcb],
        signal: ctx.signal,
        memGiB: await boardMemGiB([files.pcb]),
        onWait: (w) => ctx.progress(0, w),
      });

      let jobReleased = false;
      const releaseJob = () => {
        if (jobReleased) return;
        jobReleased = true;
        job.release();
      };

      try {
        if (args.action === "show") {
          const pictures = await silk.showSilk(
            cli,
            files.pcb,
            join(work, "pictures"),
            args.side === "both" ? ["F", "B"] : [args.side],
            args.dpi,
            1,
            ctx.signal,
          );
          const relPics = pictures.map((pic) => relative(project.dir, pic));
          return ok(`Silkscreen views written: ${relPics.join(", ")}`, { pictures: relPics });
        }

        if (args.action === "check") {
          const model = await silk.buildSilkModel(await readFile(files.pcb, "utf8"), {
            cli,
            workDir: work,
            signal: ctx.signal,
          });
          const verdict = silk.judge(model, plan);
          const reportPath = join(work, "silk-check.json");
          await writeJson(reportPath, verdict);
          const issueRows = verdict.rows.filter((row) => row.issues.length > 0);
          const cappedLimit = Math.min(args.limit, 200);
          const shownRows = issueRows.slice(0, cappedLimit);
          const shownTexts = verdict.text_rows.filter((row) => row.issues.length > 0).slice(0, cappedLimit);
          const relReport = relative(project.dir, reportPath);
          const lines = [
            `Silkscreen ${files.stem}: ${verdict.labels} labels (${verdict.clean} clean, ${verdict.bad} with issues); ${verdict.wanted} wanted; free texts ${verdict.texts} (${verdict.texts_bad} with issues). Report: ${relReport}`,
            ...shownRows.map(
              (r) => `- ${r.ref} (${r.side}): ${r.issues.map((i) => i.kind).join(", ")}`,
            ),
            ...(issueRows.length > shownRows.length
              ? [`... (${issueRows.length - shownRows.length} more label issues in ${relReport})`]
              : []),
          ];
          return ok(lines.join("\n"), {
            labels: verdict.labels,
            wanted: verdict.wanted,
            clean: verdict.clean,
            bad: verdict.bad,
            counts: verdict.counts,
            texts: verdict.texts,
            textsBad: verdict.texts_bad,
            textCounts: verdict.text_counts,
            issueRows: shownRows,
            truncatedIssueRows: Math.max(0, issueRows.length - shownRows.length),
            textIssueRows: shownTexts,
            reportPath: relReport,
          });
        }

        if (args.dryRun) {
          const res = await silk.silkDryRun(files.pcb, plan, cli, work, ctx.signal);
          const reportPath = join(work, "silk-dryrun.json");
          await writeJson(reportPath, res);
          const relReport = relative(project.dir, reportPath);
          return ok(
            `Silkscreen dry-run: ${res.placed}/${res.wanted} placed, ${res.fit_nowhere} fit nowhere. Report: ${relReport}`,
            { placed: res.placed, wanted: res.wanted, fitNowhere: res.fit_nowhere, blockers: res.blockers, reportPath: relReport },
          );
        }

        const outDir = join(work, "candidate");
        const origin = await designFileHashes(project.dir, { pcb: files.pcb });
        const placed = await silk.silkPlace({
          pcb: files.pcb,
          out: outDir,
          plan,
          cli,
          pictures: false,
          signal: ctx.signal,
          log: (s) => ctx.progress(0.5, s),
        });
        await writeJson(join(outDir, "origin.json"), { project: project.dir, files: origin });
        const reportPath = join(work, "silk-place.json");
        await writeJson(reportPath, placed);

        let adoption: Awaited<ReturnType<typeof adoptCandidate>> | null = null;
        if (args.adopt && placed.only_labels_changed) {
          // Silk placement is complete; release this governor slot before adoptCandidate admits
          // its own save slot so low-RAM hosts never self-deadlock.
          releaseJob();
          adoption = await adoptCandidate(ctx, {
            candidate: placed.board,
            board: relative(project.dir, files.pcb),
            reason: args.reason,
            ...(args.replaceNewer ? { replaceNewer: true } : {}),
            replaceNewerArg: "replaceNewer",
            ...(args.locksApproved ? { locks_approved: args.locksApproved } : {}),
          });
        }

        const relBoard = relative(project.dir, placed.board);
        const relReport = relative(project.dir, reportPath);
        const lines = [
          `Silkscreen placed (${placed.mode}): ${placed.kept} kept, ${placed.placed} placed; bad labels ${placed.before.bad} -> ${placed.after.bad}; ${placed.fit_nowhere.length} fit nowhere; only labels changed: ${placed.only_labels_changed}.`,
          `Candidate: ${relBoard} (full report: ${relReport})`,
          ...(adoption
            ? [adoption.text]
            : args.adopt && !placed.only_labels_changed
              ? ["Not adopted: solver changed non-label items; inspect candidate before applying."]
              : ["Not adopted; re-run with adopt=true to apply."]),
        ];

        return ok(lines.join("\n"), {
          candidate: relBoard,
          reportPath: relReport,
          placed: placed.placed,
          kept: placed.kept,
          wanted: placed.wanted,
          onlyLabelsChanged: placed.only_labels_changed,
          before: { labels: placed.before.labels, bad: placed.before.bad },
          after: { labels: placed.after.labels, bad: placed.after.bad },
          fitNowhere: placed.fit_nowhere.slice(0, Math.min(args.limit, 200)),
          truncatedFitNowhere: Math.max(0, placed.fit_nowhere.length - Math.min(args.limit, 200)),
          ...(adoption ? { adoption: adoption.data } : {}),
        });
      } finally {
        releaseJob();
      }
    }),
});

export const v2PcbTools = [
  withMutationReceipt(pcb_place),
  withMutationReceipt(pcb_outline),
  withMutationReceipt(pcb_copper),
  withMutationReceipt(board_eco, { isReadOnlyCall: (args) => args["apply"] === false || args["adopt"] !== true }),
  withMutationReceipt(board_silk, { isReadOnlyCall: (args) => args["action"] !== "place" || args["dryRun"] === true || args["adopt"] !== true }),
  ...v2StackupTools,
] as const;
void dirname;
