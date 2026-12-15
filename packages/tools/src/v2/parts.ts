/**
 * Fabdesk v2 parts tools: `parts_search` and `part_describe`.
 * Direct KiCad library queries with zero hardcoded eval role filters.
 */
import { z } from "zod/v4";
import { defineTool } from "../registry";
import { ok, table } from "../tools/common";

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
    limit: z.number().int().min(1).max(50).default(15),
  },
  annotations: READ_ONLY,
  handler: async ({ query, kind, limit }, ctx) => {
    const kinds = kind ? [kind] : (["symbol", "footprint"] as const);
    const settled = await Promise.allSettled(
      kinds.map(async (searched) => {
        const matches = await (searched === "symbol"
          ? ctx.services.design.searchSymbols(query, limit, ctx.project?.dir)
          : ctx.services.design.searchFootprints(query, limit, ctx.project?.dir));
        const hits = matches.slice(0, limit).map(({ libId, description }) => ({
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
    "Inspect exact pin numbers/names/positions of a KiCad symbol or exact pad numbers/sizes/courtyard/3D availability of a footprint. Pass checkFootprintLibId with kind='symbol' to verify pin-to-pad compatibility in the same call.",
  inputSchema: {
    kind: z.enum(["symbol", "footprint"]),
    libId: z.string().min(3).max(300).describe("Exact Library:Name identifier from parts_search."),
    checkFootprintLibId: z
      .string()
      .min(3)
      .max(300)
      .optional()
      .describe("Optional footprint Library:Name (with kind='symbol') to check exact pin-to-pad compatibility."),
  },
  annotations: READ_ONLY,
  handler: async ({ kind, libId, checkFootprintLibId }, ctx) => {
    const part = await ctx.services.design.describePart(kind, libId, ctx.project?.dir);
    const compatibility =
      kind === "symbol" && checkFootprintLibId
        ? await ctx.services.design.checkPartCompatibility(libId, checkFootprintLibId, undefined, ctx.project?.dir)
        : undefined;

    const rows = kind === "symbol" ? (part.pins ?? []) : (part.pads ?? []);
    const lines = [
      `${kind} ${libId}: ${part.description || "(no description)"}`,
      ...(kind === "footprint"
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
      part,
      ...(compatibility ? { compatibility } : {}),
    });
  },
});

export const v2PartsTools = [parts_search, part_describe] as const;
