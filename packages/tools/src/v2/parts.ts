/**
 * Fabdesk v2 parts tools: `parts_search` and `part_describe`.
 * Direct KiCad library queries with zero hardcoded eval role filters.
 */
import { z } from "zod/v4";
import { defineTool, ToolError } from "../registry";
import { ok, table } from "../tools/common";

const LIKELY_FOOTPRINT_LIBRARY_RE =
  /^(?:Audio_Module|Battery|Button_Switch_|Capacitor_|Connector_|Converter_|Crystal|Diode_|Display_|Fiducial|Filter|Fuse|Heatsink|Inductor_|Jumper|LED_|Module|MountingHole|OptoDevice|Oscillator|Package_|Potentiometer_|RF_|Relay_|Resistor_|Rotary_Encoder|Sensor_|Socket|Symbol|TerminalBlock|TestPoint|Transformer_|Valve|Varistor)/i;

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
  handler: async ({ query, kind, limit }, ctx) => {
    const cappedLimit = Math.min(limit, 50);
    const kinds = kind ? [kind] : (["symbol", "footprint"] as const);
    const settled = await Promise.allSettled(
      kinds.map(async (searched) => {
        const matches = await (searched === "symbol"
          ? ctx.services.design.searchSymbols(query, cappedLimit, ctx.project?.dir)
          : ctx.services.design.searchFootprints(query, cappedLimit, ctx.project?.dir));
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

    if (!sections.length) throw (settled[0] as PromiseRejectedResult).reason;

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
  title: "Describe a KiCad symbol or footprint",
  description:
    "Inspect an exact Library:Name identifier (use parts_search first to search by keyword). Returns exact symbol pin numbers/names/positions or footprint pad numbers/sizes/courtyard/3D availability. Omit kind to auto-detect symbol vs footprint. Pass checkFootprintLibId to verify pin-to-pad compatibility in the same call.",
  inputSchema: {
    kind: z.enum(["symbol", "footprint"]).optional().describe("Optional; omit to auto-detect symbol vs footprint."),
    libId: z.string().min(3).max(300).describe("Exact Library:Name identifier from parts_search."),
    checkFootprintLibId: z
      .string()
      .min(3)
      .max(300)
      .optional()
      .describe("Optional footprint Library:Name (for a symbol) to check exact pin-to-pad compatibility."),
    project: z
      .string()
      .min(1)
      .optional()
      .describe("Optional project selector (active project libraries are searched automatically when a project is open)."),
  },
  annotations: READ_ONLY,
  handler: async ({ kind, libId, checkFootprintLibId }, ctx) => {
    if (!libId.includes(":")) {
      throw new ToolError(
        `libId must be an exact "Library:Name" identifier (got "${libId}"); use parts_search first to find matching Library:Name IDs.`,
        "invalid_args",
      );
    }
    let resolvedKind: "symbol" | "footprint";
    let part: Awaited<ReturnType<typeof ctx.services.design.describePart>>;
    if (kind) {
      resolvedKind = kind;
      part = await ctx.services.design.describePart(kind, libId, ctx.project?.dir);
    } else if (checkFootprintLibId) {
      resolvedKind = "symbol";
      part = await ctx.services.design.describePart("symbol", libId, ctx.project?.dir);
    } else {
      const order: readonly ["symbol" | "footprint", "symbol" | "footprint"] = LIKELY_FOOTPRINT_LIBRARY_RE.test(libId)
        ? ["footprint", "symbol"]
        : ["symbol", "footprint"];
      try {
        resolvedKind = order[0];
        part = await ctx.services.design.describePart(order[0], libId, ctx.project?.dir);
      } catch (firstErr) {
        try {
          resolvedKind = order[1];
          part = await ctx.services.design.describePart(order[1], libId, ctx.project?.dir);
        } catch (secondErr) {
          const symErr = order[0] === "symbol" ? firstErr : secondErr;
          const fpErr = order[0] === "footprint" ? firstErr : secondErr;
          throw new Error(
            `Could not describe "${libId}" as symbol (${symErr instanceof Error ? symErr.message : String(symErr)}) or footprint (${fpErr instanceof Error ? fpErr.message : String(fpErr)}).`,
          );
        }
      }
    }
    const compatibility =
      resolvedKind === "symbol" && checkFootprintLibId
        ? await ctx.services.design.checkPartCompatibility(libId, checkFootprintLibId, undefined, ctx.project?.dir)
        : undefined;

    const rows = resolvedKind === "symbol" ? (part.pins ?? []) : (part.pads ?? []);
    const lines = [
      `${resolvedKind} ${libId}: ${part.description || "(no description)"}`,
      ...(resolvedKind === "footprint"
        ? [
            `Package: ${JSON.stringify(part.package ?? { status: "unsupported" })}`,
            `Fabrication: ${JSON.stringify(part.fabrication ?? { status: "unsupported" })}`,
          ]
        : []),
      ...(rows.length ? [table(rows)] : ["(no pins/pads reported)"]),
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
      part,
      ...(compatibility ? { compatibility } : {}),
    });
  },
});

export const v2PartsTools = [parts_search, part_describe] as const;
