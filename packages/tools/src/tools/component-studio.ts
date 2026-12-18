import { z } from "zod/v4";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import type { StudioChecks, StudioOffer, StudioStock } from "@fabdesk/protocol";
import { defineTool, ToolError } from "../registry";
import { choice, componentFile, componentInventory } from "../component-identity";
import { jailPath, writeJson, exists } from "../fs";
import { ok, requireBoard, requireKicad, runLiveDrc } from "./common";
import { snapshotProjectDependencies, assertProjectDependencies } from "../project-dependencies";

// Keep the two sides of a clearance finding together. Many KiCad violations
// have identical descriptions; the item text and position identify the fix.
export function checkNote(source: "DRC" | "ERC", v: import("@fabdesk/kicad").DrcViolation) {
  const compact = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 160);
  const items = v.items
    .slice(0, 2)
    .map((i) =>
      compact(i.description).replace(
        /^PCB text '(.+)' on ([FB])\.Silkscreen$/,
        (_, text, layer) => "'" + text + "' (" + (layer === "F" ? "front" : "back") + ")",
      ),
    )
    .filter(Boolean);
  const pos = v.items.find((i) => i.pos)?.pos;
  const location = pos
    ? "(" + Number(pos.x.toFixed(2)) + ", " + Number(pos.y.toFixed(2)) + ") mm"
    : "";
  return [source + " \u00b7 " + compact(v.description || v.rule), items.join(" \u2194 "), location]
    .filter(Boolean)
    .join("\n");
}

const num = z.number().finite().int().nonnegative().nullish();
const listing = z.object({
  componentCode: z.string().regex(/^C\d+$/),
  componentModelEn: z.string(),
  componentBrandEn: z.string().nullish(),
  componentLibraryType: z.string().nullish(),
  componentSpecificationEn: z.string().nullish(),
  stockCount: num,
  leastPatchNumber: num,
  lossNumber: num,
  componentPrices: z
    .array(
      z.object({
        startNumber: z.number(),
        endNumber: z.number(),
        productPrice: z.number().nonnegative(),
      }),
    )
    .nullish(),
});
export function parseOffers(value: unknown): StudioOffer[] {
  const rows = z
    .object({ data: z.object({ componentPageInfo: z.object({ list: z.array(z.unknown()) }) }) })
    .parse(value).data.componentPageInfo.list;
  const offers = rows.flatMap((row) => {
    const item = listing.safeParse(row);
    if (!item.success) return [];
    const a = item.data;
    return [
      {
        code: a.componentCode,
        mpn: a.componentModelEn,
        brand: a.componentBrandEn ?? "",
        package: a.componentSpecificationEn ?? "",
        library: a.componentLibraryType ?? "",
        stock: a.stockCount ?? null,
        minimum: a.leastPatchNumber ?? null,
        loss: a.lossNumber ?? null,
        prices: (a.componentPrices ?? []).map((p) => ({
          from: p.startNumber,
          to: p.endNumber,
          usd: p.productPrice,
        })),
      },
    ];
  });
  if (rows.length && !offers.length) throw new Error("Invalid catalog response");
  return offers;
}
async function lookup(keyword: string, signal: AbortSignal) {
  const response = await fetch(
    "https://jlcpcb.com/api/overseas-pcb-order/v1/shoppingCart/smtGood/selectSmtComponentList",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keyword, currentPage: 1, pageSize: 25 }),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(9500)]),
    },
  );
  if (!response.ok) throw new Error("Catalog unavailable");
  const offers = parseOffers(await response.json());
  return /^C\d+$/i.test(keyword)
    ? offers.filter((o) => o.code === keyword.toUpperCase())
    : offers.slice(0, 8);
}

const writers = new Set<string>();
export const componentStudio = defineTool({
  name: "component_studio",
  boardScoped: true,
  toolset: "render",
  title: "Board readiness",
  description:
    "Inspect component assignments, save confirmed preview adjustments, check KiCad or look up requested catalog codes.",
  inputSchema: {
    action: z.enum(["inspect", "save", "checks", "stock"]),
    revision: z.string().optional(),
    edits: z.array(choice).min(1).max(10000).optional(),
    keywords: z.array(z.string().trim().min(2).max(120)).min(1).max(80).optional(),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  longRunning: true,
  handler: async (args, ctx) => {
    const project = ctx.requireProject(),
      dir = project.dir,
      board = await requireBoard(project);
    const inventory = async () => componentInventory(dir, await readFile(board, "utf8"));
    const { report, choices } = await inventory();
    if (args.action === "inspect") return ok("Inspected components", report);
    function check(id: string) {
      if (id !== args.revision)
        throw new ToolError(
          "Board inputs changed. Refresh and review components again.",
          "precondition",
        );
    }
    check(report.revision);
    if (args.action === "save") {
      if (!args.edits) throw new ToolError("Select assignments to save", "invalid_args");
      const parts = new Map(report.parts.map((p) => [p.ref, p]));
      for (const edit of args.edits) {
        if (parts.get(edit.ref)?.key !== edit.key)
          throw new ToolError("Footprint changed. Review " + edit.ref, "precondition");
        if (!edit.lcsc && !edit.mpn && !edit.adjustment) choices.delete(edit.ref);
        else choices.set(edit.ref, edit);
      }
      if (writers.has(dir))
        throw new ToolError(
          "Another component update is pending. Refresh and retry.",
          "precondition",
        );
      writers.add(dir);
      try {
        const file = await jailPath(dir, componentFile);
        check((await inventory()).report.revision);
        ctx.signal.throwIfAborted();
        await writeJson(file, { version: 1, choices: [...choices.values()] });
        return ok("Saved component choices", (await inventory()).report);
      } finally {
        writers.delete(dir);
      }
    }
    if (args.action === "stock") {
      if (!args.keywords?.length) throw new ToolError("Choose components to check", "invalid_args");
      if (process.env["FABDESK_OFFLINE"] === "1")
        throw new ToolError("Catalog lookup is disabled offline", "precondition");
      const queue = [...new Set(args.keywords)];
      const items: StudioStock["items"] = [];
      await Promise.all(
        Array.from({ length: 3 }, async () => {
          while (queue.length) {
            ctx.signal.throwIfAborted();
            const keyword = queue.shift()!;
            try {
              items.push({ keyword, offers: await lookup(keyword, ctx.signal), error: null });
            } catch {
              ctx.signal.throwIfAborted();
              items.push({ keyword, offers: [], error: "Lookup unavailable" });
            }
          }
        }),
      );
      check((await inventory()).report.revision);
      return ok("Checked catalog", { items, at: new Date().toISOString() } satisfies StudioStock);
    }
    const deps = await snapshotProjectDependencies(dir),
      cli = await requireKicad(ctx);
    const schematic = await jailPath(dir, "board.kicad_sch"),
      parity = await exists(schematic);
    const result: StudioChecks = { drc: null, erc: null, notes: [] };
    const scratch = await mkdtemp(join(tmpdir(), "fabdesk-readiness-"));
    try {
      try {
        const d = await runLiveDrc(ctx, cli, {
          board,
          outFile: join(scratch, "drc.json"),
          parity,
          refill: true,
          severity: "all",
          signal: ctx.signal,
        });
        result.drc = {
          ...d.counts,
          parity: d.schematicParityChecked ? d.schematicParity.length : null,
        };
        result.notes.push(
          ...[...d.unconnected, ...d.schematicParity, ...d.violations]
            .slice(0, 5)
            .map((v) => checkNote("DRC", v)),
        );
      } catch (e) {
        result.notes.push("DRC unavailable. " + String(e));
      }
      ctx.signal.throwIfAborted();
      if (parity)
        try {
          const e = await ctx.services.kicad.runErc(cli, {
            schematic,
            outFile: join(scratch, "erc.json"),
            severity: "all",
            signal: ctx.signal,
          });
          result.erc = e.counts;
          result.notes.push(...e.violations.slice(0, 5).map((v) => checkNote("ERC", v)));
        } catch (e) {
          result.notes.push("ERC unavailable. " + String(e));
        }
      else result.notes.push("No schematic. ERC and schematic parity are unavailable.");
      ctx.signal.throwIfAborted();
      await assertProjectDependencies(dir, deps);
      check((await inventory()).report.revision);
      return ok("Checked board", result);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
});
