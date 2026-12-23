import {datasheet,groundPart} from "./grounding";
/**
 * Fabdesk v2 parts tools: `parts_search` and `part_describe`.
 * Direct KiCad library queries with zero hardcoded eval role filters.
 */
import { z } from "zod/v4";
import { defineTool, ToolError, type ToolContext } from "../registry";
import { ok, table } from "../tools/common";

async function resolveOptionalProjectDir(
  projectRef: string | undefined,
  ctx: ToolContext,
): Promise<string | undefined> {
  if (ctx.accessMode === "review") return ctx.project?.dir;
  if (!projectRef) return ctx.project?.dir;
  const resolved = await ctx.services.projects.resolve(projectRef).catch(() => null);
  return resolved?.dir ?? ctx.project?.dir;
}

const LIKELY_FOOTPRINT_LIBRARY_RE =
  /^(?:Audio_Module|Battery|Button_Switch_|Capacitor_|Connector_|Converter_|Crystal|Diode_|Display_|Fiducial|Filter|Fuse|Heatsink|Inductor_|Jumper|LED_|Module|MountingHole|OptoDevice|Oscillator|Package_|Potentiometer_|RF_|Relay_|Resistor_|Rotary_Encoder|Sensor_|Socket|Symbol|TerminalBlock|TestPoint|Transformer_|Valve|Varistor)/i;

function classifyLibraryError(err: unknown): ToolError | null {
  const msg = err instanceof Error ? err.message : String(err);
  if (/ECONNREFUSED|Unable to connect|ConnectionRefused|bridge unreachable|bridge unavailable|timed out/i.test(msg)) {
    return new ToolError(
      `KiCad library query failed because the PCB bridge is unavailable (${msg}). Call fabplane_status to verify bridge readiness and retry.`,
      "unavailable",
    );
  }
  if (/no enabled (?:symbol|footprint) library/i.test(msg)) {
    return new ToolError(
      `KiCad library table does not have that library enabled yet (${msg}). Check fabplane_status for bundled library paths or initialize project libraries before retrying.`,
      "precondition",
    );
  }
  return null;
}

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
  idempotentHint: true,
} as const;

export const parts_search = defineTool({
  name: "parts_search",
  toolset: "core",
  scope: "global",
  title: "Search KiCad symbol and footprint libraries",
  description:
    "Search local project and bundled KiCad symbol and footprint libraries. Returns exact Library:Name IDs and descriptions.",
  inputSchema: {
    query: z.string().min(1).max(200),
    kind: z.enum(["symbol", "footprint"]).optional().describe("Omit to search both symbols and footprints."),
    limit: z.number().int().min(1).default(15).describe("Maximum hits per kind (clamped to 50)."),
    project: z
      .string()
      .min(1)
      .optional()
      .describe("Optional project selector (active project libraries are searched automatically when a project is open)."),
  },
  annotations: READ_ONLY,
  handler: async ({ query, kind, limit, project }, ctx) => {
    const projectDir = await resolveOptionalProjectDir(project, ctx);
    const cappedLimit = Math.min(limit, 50);
    const kinds = kind ? [kind] : (["symbol", "footprint"] as const);
    const settled = await Promise.allSettled(
      kinds.map(async (searched) => {
        const matches = await (searched === "symbol"
          ? ctx.services.design.searchSymbols(query, cappedLimit, projectDir)
          : ctx.services.design.searchFootprints(query, cappedLimit, projectDir));
        const hits = matches.slice(0, cappedLimit).map(({ libId, description }) => ({
          ...(kind ? {} : { kind: searched }),
          libId,
          description,
        }));
        const heading = searched === "symbol" ? "Symbols" : "Footprints";
        return {
          hits,
          text: hits.length
            ? `${heading} matching "${query}":\n${table(hits, ["libId", "description"])}`
            : `No ${searched} libraries matched "${query}".`,
        };
      }),
    );

    const sections = settled.flatMap((entry) => (entry.status === "fulfilled" ? [entry.value] : []));
    const failed = settled.flatMap((entry, index) =>
      entry.status === "rejected"
        ? [{ kind: kinds[index]!, error: entry.reason instanceof Error ? entry.reason.message : String(entry.reason) }]
        : [],
    );

    if (!sections.length) {
      const reason = (settled[0] as PromiseRejectedResult).reason;
      throw classifyLibraryError(reason) ?? reason;
    }

    return ok(
      [...sections.map((s) => s.text), ...failed.map((f) => `${f.kind} search failed: ${f.error}`)].join("\n\n"),
      {
        query,
        kind: kind ?? null,
        hits: sections.flatMap((s) => s.hits),
        ...(failed.length ? { failed } : {}),
      },
    );
  },
});

export const part_describe = defineTool({
  name: "part_describe",
  toolset: "core",
  scope: "global",
  title: "Describe one or more KiCad symbols or footprints",
  description:
    "Inspect exact pin numbers/names/positions of KiCad symbols or pad numbers/sizes/courtyard/3D availability of footprints. Pass libId for one part or libIds (up to 25) to inspect a batch in a single call. Omit kind to auto-detect symbol vs footprint. Pass checkFootprintLibId with a single symbol libId to verify pin-to-pad compatibility in the same call.",
  inputSchema: {
    lcsc: z.string().regex(/^C[0-9]{1,12}$/).optional().describe("Public LCSC product code for timestamped availability."),
    datasheet: datasheet.optional().describe("Project PDF page and optional exact rating quotations (pdftotext)."),
    kind: z.enum(["symbol", "footprint"]).optional().describe("Optional; omit to auto-detect symbol vs footprint."),
    libId: z.string().min(3).max(300).optional().describe("Single exact Library:Name identifier from parts_search."),
    libIds: z
      .array(z.string().min(3).max(300))
      .min(1)
      .max(25)
      .optional()
      .describe("Batch of exact Library:Name identifiers (up to 25) to inspect in one call."),
    checkFootprintLibId: z
      .string()
      .min(3)
      .max(300)
      .optional()
      .describe("Optional footprint Library:Name (for a single symbol libId) to check exact pin-to-pad compatibility."),
    project: z
      .string()
      .min(1)
      .optional()
      .describe("Optional project selector (active project libraries are searched automatically when a project is open)."),
  },
  annotations: {...READ_ONLY,openWorldHint:true},
  handler: async ({ lcsc, datasheet: pdf, kind, libId, libIds, checkFootprintLibId, project }, ctx) => {
    const projectDir = await resolveOptionalProjectDir(project, ctx);
    if ((lcsc || pdf) && libIds)
      throw new ToolError("Ground one part per request.", "invalid_args");
    if (lcsc && ctx.accessMode === "review")
      throw new ToolError("Live supplier lookup unavailable in review mode.", "precondition");
    const evidence = lcsc || pdf ? await groundPart(projectDir, lcsc, pdf, ctx.signal) : undefined;
    if (evidence && !libId) return ok("Part evidence without CAD mapping.", evidence);
    const resolveOne = async (
      id: string,
      explicitKind?: "symbol" | "footprint",
      forceSymbol?: boolean,
    ): Promise<{ resolvedKind: "symbol" | "footprint"; part: Awaited<ReturnType<typeof ctx.services.design.describePart>> }> => {
      if (!id.includes(":")) {
        throw new ToolError(
          `libId must be an exact "Library:Name" identifier (got "${id}"); use parts_search first to find matching Library:Name IDs.`,
          "invalid_args",
        );
      }
      if (explicitKind) {
        try {
          return { resolvedKind: explicitKind, part: await ctx.services.design.describePart(explicitKind, id, projectDir) };
        } catch (err) {
          throw classifyLibraryError(err) ?? err;
        }
      }
      if (forceSymbol) {
        try {
          return { resolvedKind: "symbol", part: await ctx.services.design.describePart("symbol", id, projectDir) };
        } catch (err) {
          throw classifyLibraryError(err) ?? err;
        }
      }
      const order: readonly ["symbol" | "footprint", "symbol" | "footprint"] = LIKELY_FOOTPRINT_LIBRARY_RE.test(id)
        ? ["footprint", "symbol"]
        : ["symbol", "footprint"];
      try {
        return { resolvedKind: order[0], part: await ctx.services.design.describePart(order[0], id, projectDir) };
      } catch (firstErr) {
        const classified = classifyLibraryError(firstErr);
        if (classified?.code === "unavailable") throw classified;
        try {
          return { resolvedKind: order[1], part: await ctx.services.design.describePart(order[1], id, projectDir) };
        } catch (secondErr) {
          const secondClassified = classifyLibraryError(secondErr);
          if (secondClassified?.code === "unavailable") throw secondClassified;
          if (classified) throw classified;
          if (secondClassified) throw secondClassified;
          const symErr = order[0] === "symbol" ? firstErr : secondErr;
          const fpErr = order[0] === "footprint" ? firstErr : secondErr;
          throw new Error(
            `Could not describe "${id}" as symbol (${symErr instanceof Error ? symErr.message : String(symErr)}) or footprint (${fpErr instanceof Error ? fpErr.message : String(fpErr)}).`,
          );
        }
      }
    };

    const formatPart = (
      id: string,
      resolvedKind: "symbol" | "footprint",
      part: Awaited<ReturnType<typeof ctx.services.design.describePart>>,
    ) => {
      const rows = resolvedKind === "symbol" ? (part.pins ?? []) : (part.pads ?? []);
      return [
        `${resolvedKind} ${id}: ${part.description || "(no description)"}`,
        ...(part.datasheet && part.datasheet !== "~" ? [`Datasheet (library reference): ${part.datasheet}`] : []),
        ...(resolvedKind === "footprint"
          ? [
              `Package: ${JSON.stringify(part.package ?? { status: "unsupported" })}`,
              `Fabrication: ${JSON.stringify(part.fabrication ?? { status: "unsupported" })}`,
            ]
          : []),
        ...(rows.length ? [table(rows)] : ["(no pins/pads reported)"]),
      ];
    };

    if (libIds?.length && !libId) {
      const settled = await Promise.allSettled(libIds.map((id) => resolveOne(id, kind, false)));
      const parts: Array<Record<string, unknown>> = [];
      const errors: Array<{ libId: string; error: string }> = [];
      const blocks: string[] = [];
      for (let i = 0; i < libIds.length; i++) {
        const id = libIds[i]!;
        const res = settled[i]!;
        if (res.status === "fulfilled") {
          parts.push({ kind: res.value.resolvedKind, libId: id, part: res.value.part });
          blocks.push(formatPart(id, res.value.resolvedKind, res.value.part).join("\n"));
        } else {
          const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
          errors.push({ libId: id, error: msg });
          blocks.push(`ERROR ${id}: ${msg}`);
        }
      }
      if (!parts.length && errors.length === 1) {
        throw (settled[0] as PromiseRejectedResult).reason;
      }
      return ok(blocks.join("\n\n"), {
        parts,
        ...(errors.length ? { errors } : {}),
      });
    }

    if (!libId) {
      throw new ToolError("Provide either libId or libIds (array of Library:Name identifiers).", "invalid_args");
    }

    const { resolvedKind, part } = await resolveOne(libId, kind, Boolean(checkFootprintLibId));
    const compatibility =
      resolvedKind === "symbol" && checkFootprintLibId
        ? await ctx.services.design.checkPartCompatibility(libId, checkFootprintLibId, undefined, projectDir)
        : undefined;

    const lines = [
      ...formatPart(libId, resolvedKind, part),
      ...(compatibility
        ? [
            `Compatibility with ${checkFootprintLibId}: ${compatibility.compatible ? "compatible" : "INCOMPATIBLE"} (matched: ${compatibility.pinPad.matched.join(", ") || "none"})`,
            ...(compatibility.issues.length ? [`Issues: ${compatibility.issues.join("; ")}`] : []),
            ...(compatibility.warnings.length ? [`Warnings: ${compatibility.warnings.join("; ")}`] : []),
          ]
        : []),
    ];

    return ok(lines.join("\n"), {
      kind: resolvedKind,
      ...evidence,
      part,
      ...(compatibility ? { compatibility } : {}),
    });
  },
});

export const v2PartsTools = [parts_search, part_describe] as const;
