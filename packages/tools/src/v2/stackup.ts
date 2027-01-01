/**
 * High-layer-count stackup, coil generation, and native manufacturing export.
 * Native format (`board.stackup.json` / `board.geometry.json`) holds up to 160 copper layers.
 * Boards with 32 or fewer copper layers stay 1:1 with KiCad names.
 */
import { z } from "zod/v4";
import {
  BOARD_GEOMETRY_PATH,
  BOARD_STACKUP_PATH,
  BoardGeometry,
  BoardStackup,
  CoilSpec,
  defaultStackup,
  emptyGeometry,
  generateCoil,
  kicadCompatibility,
  NATIVE_COPPER_LAYER_LIMIT,
  parseCoilRequest,
  validateStackup,
} from "@fabdesk/protocol";
import { PROJECT_FILES, jailPath, readJsonIfPresent, writeJson } from "../fs";
import { withMutationReceipt } from "../mutation-kernel";
import { defineTool, ToolError } from "../registry";
import { assertEditAccess } from "../access-policy";
import { ok, p } from "../tools/common";

const MUTATING = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false,
  idempotentHint: false,
} as const;

const ROLE_LETTER: Record<string, "signal" | "power" | "ground"> = {
  S: "signal",
  P: "power",
  G: "ground",
};

export async function loadStackup(dir: string): Promise<BoardStackup | null> {
  const raw = await readJsonIfPresent<unknown>(await jailPath(dir, PROJECT_FILES.stackup));
  if (raw === null) return null;
  const parsed = BoardStackup.safeParse(raw);
  if (!parsed.success) {
    throw new ToolError(
      `${BOARD_STACKUP_PATH} is not a valid stackup: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      "precondition",
    );
  }
  return parsed.data;
}

export async function loadGeometry(dir: string): Promise<BoardGeometry | null> {
  const raw = await readJsonIfPresent<unknown>(await jailPath(dir, PROJECT_FILES.geometry));
  if (raw === null) return null;
  const parsed = BoardGeometry.safeParse(raw);
  if (!parsed.success) {
    throw new ToolError(
      `${BOARD_GEOMETRY_PATH} is not valid geometry: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      "precondition",
    );
  }
  return parsed.data;
}

function stackupFromInput(args: {
  layers?: number;
  roles?: string;
  thicknessUm?: number;
}): BoardStackup {
  const n = args.roles?.length || args.layers || 2;
  const stackup = defaultStackup(n);
  const letters = args.roles?.toUpperCase();
  const copper = stackup.copper.map((layer, i) => {
    const role = letters ? ROLE_LETTER[letters[i] ?? ""] ?? layer.role : layer.role;
    return {
      ...layer,
      role,
      thicknessUm: args.thicknessUm ?? layer.thicknessUm,
    };
  });
  return BoardStackup.parse({
    contract: "fabplane.board-stackup.v1",
    version: 1,
    copper,
    dielectrics: stackup.dielectrics,
    vias: stackup.vias,
  });
}

export const stackup_edit = defineTool({
  name: "stackup_edit",
  boardScoped: true,
  toolset: "core",
  title: "Create, read, or validate a copper stackup",
  description:
    "Get, set, or validate board.stackup.json (up to 160 copper layers). kicad_compat reports KiCad 32-layer extras without dropping them.",
  inputSchema: {
    action: z.enum(["get", "set", "validate", "kicad_compat"]).default("get"),
    layers: z.number().int().min(1).max(NATIVE_COPPER_LAYER_LIMIT).optional(),
    roles: z.string().min(1).max(NATIVE_COPPER_LAYER_LIMIT).regex(/^[SPGspg]+$/).optional(),
    thicknessUm: z.number().positive().max(400).optional(),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
    idempotentHint: true,
  },
  handler: async (args, ctx) => {
    const project = ctx.requireProject();
    const existing = await loadStackup(project.dir);
    const geometry = await loadGeometry(project.dir);

    if (args.action === "set") {
      assertEditAccess(ctx, "write board.stackup.json");
      if (!args.roles && args.layers === undefined) {
        throw new ToolError("action=set needs layers or roles.", "invalid_args");
      }
      const stackup = stackupFromInput({
        ...(args.layers !== undefined ? { layers: args.layers } : {}),
        ...(args.roles !== undefined ? { roles: args.roles } : {}),
        ...(args.thicknessUm !== undefined ? { thicknessUm: args.thicknessUm } : {}),
      });
      const checked = validateStackup(stackup, geometry ?? undefined);
      if (!checked.ok) {
        throw new ToolError(
          `Invalid stackup: ${checked.issues.filter((i) => i.severity === "error").map((i) => i.message).join("; ")}`,
          "invalid_args",
          { issues: checked.issues },
        );
      }
      await writeJson(p(project, PROJECT_FILES.stackup), stackup);
      if (!geometry) {
        const widthMm = project.manifest().board.widthMm ?? 40;
        const heightMm = project.manifest().board.heightMm ?? 40;
        await writeJson(p(project, PROJECT_FILES.geometry), emptyGeometry(widthMm, heightMm));
      }
      if (project.manifest().board.layers !== stackup.copper.length) {
        await project.updateManifest({ board: { ...project.manifest().board, layers: stackup.copper.length } });
      }
      const compat = kicadCompatibility(stackup);
      return ok(
        `Wrote ${BOARD_STACKUP_PATH} (${stackup.copper.length} copper layers). ${compat.summary}`,
        { stackup, issues: checked.issues, compatibility: compat, path: BOARD_STACKUP_PATH },
      );
    }

    const stackup = existing ?? defaultStackup(project.manifest().board.layers ?? 2);
    const checked = validateStackup(stackup, geometry ?? undefined);
    const compat = kicadCompatibility(stackup);
    if (args.action === "kicad_compat") {
      return ok(compat.summary, { compatibility: compat, stackup, issues: checked.issues });
    }
    if (args.action === "validate") {
      return ok(
        checked.ok
          ? `Stackup is valid (${stackup.copper.length} copper layers). ${compat.summary}`
          : `Stackup has ${checked.issues.filter((i) => i.severity === "error").length} error(s).`,
        { ok: checked.ok, issues: checked.issues, compatibility: compat, stackup },
      );
    }
    return ok(
      existing
        ? `${stackup.copper.length} copper layers in ${BOARD_STACKUP_PATH}. ${compat.summary}`
        : `No ${BOARD_STACKUP_PATH} yet; showing a ${stackup.copper.length}-layer default. Call action=set to write it.`,
      { stackup, path: existing ? BOARD_STACKUP_PATH : null, issues: checked.issues, compatibility: compat },
    );
  },
});

export const coil_generate = defineTool({
  name: "coil_generate",
  boardScoped: true,
  toolset: "core",
  title: "Generate multilayer planar coils or transformers",
  description:
    "Write spiral windings into board.geometry.json with plated transitions. Numeric fields or request='8-turn 4-layer planar transformer'.",
  inputSchema: {
    kind: z.enum(["coil", "transformer"]).optional(),
    request: z.string().min(1).max(500).optional(),
    turns: z.number().positive().max(500).optional(),
    widthMm: z.number().positive().max(20).optional(),
    spacingMm: z.number().nonnegative().max(20).optional(),
    replace: z.boolean().default(false),
  },
  annotations: MUTATING,
  handler: async (args, ctx) => {
    assertEditAccess(ctx, "write coil geometry");
    const project = ctx.requireProject();
    let stackup = await loadStackup(project.dir);
    if (!stackup) {
      const n = Math.max(2, project.manifest().board.layers ?? 2);
      stackup = defaultStackup(n);
      await writeJson(p(project, PROJECT_FILES.stackup), stackup);
      if (project.manifest().board.layers !== stackup.copper.length) {
        await project.updateManifest({ board: { ...project.manifest().board, layers: stackup.copper.length } });
      }
    }
    const parsed = args.request ? parseCoilRequest(args.request, stackup) : undefined;
    const copper = parsed?.copper ?? stackup.copper.map((l) => l.index).slice(0, Math.min(4, stackup.copper.length));
    const kind = args.kind ?? parsed?.kind ?? "coil";
    const widthMm = project.manifest().board.widthMm ?? 40;
    const heightMm = project.manifest().board.heightMm ?? 40;
    const spec = CoilSpec.parse({
      kind,
      centerXMm: parsed?.centerXMm ?? widthMm / 2,
      centerYMm: parsed?.centerYMm ?? heightMm / 2,
      innerRadiusMm: parsed?.innerRadiusMm ?? Math.min(widthMm, heightMm) / 8,
      turns: args.turns ?? parsed?.turns ?? 6,
      widthMm: args.widthMm ?? parsed?.widthMm ?? 0.2,
      spacingMm: args.spacingMm ?? parsed?.spacingMm ?? args.widthMm ?? parsed?.widthMm ?? 0.2,
      copper,
      net: parsed?.net ?? (kind === "transformer" ? "PRI" : "COIL"),
      ...(kind === "transformer" || parsed?.secondaryNet ? { secondaryNet: parsed?.secondaryNet ?? "SEC" } : {}),
    });
    const current = args.replace ? emptyGeometry(widthMm, heightMm) : ((await loadGeometry(project.dir)) ?? emptyGeometry(widthMm, heightMm));
    const geometry = generateCoil(spec, current);
    const checked = validateStackup(stackup, geometry);
    await writeJson(p(project, PROJECT_FILES.geometry), geometry);
    return ok(
      `Wrote ${kind} with ${spec.turns} turns on ${spec.copper.length} layer(s) to ${BOARD_GEOMETRY_PATH} (${geometry.traces.length} traces, ${geometry.vias.length} vias).`,
      { spec, geometry, issues: checked.issues, path: BOARD_GEOMETRY_PATH },
    );
  },
});

export const v2StackupTools = [
  withMutationReceipt(stackup_edit, {
    isReadOnlyCall: (args) => args["action"] !== "set",
  }),
  withMutationReceipt(coil_generate),
] as const;
