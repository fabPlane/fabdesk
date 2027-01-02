import { realpath } from "node:fs/promises";
import { loadNetlist, parseXml } from "@fabdesk/board-workflow";
import { exportOwnedNetlist, type SchematicHierarchy } from "@fabdesk/kicad";
import { z } from "zod/v4";
import { requireKicad } from "../tools/common";
import { type ToolContext } from "../registry";

export const traceQuery = z.strictObject({
  pin: z.string().min(3).max(180).describe("Source REF.PIN on the saved schematic"),
  targetNet: z
    .string()
    .min(1)
    .max(180)
    .describe("Exact destination net including any sheet prefix"),
  maxHops: z.number().int().min(0).max(8).default(3),
});
export async function savedXml(ctx: ToolContext, hierarchy: SchematicHierarchy) {
  const cli = await requireKicad(ctx);
  return (
    await exportOwnedNetlist(cli, {
      projectDir: await realpath(ctx.requireProject().dir),
      hierarchy,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })
  ).result;
}
type Edge = { ref: string; value: string; from: string; to: string };
export function traceNets(xml: string, queries: z.infer<typeof traceQuery>[]) {
  const parts = loadNetlist(xml);
  const tree = parseXml(xml);
  const absent = new Set<string>();
  const duplicates = new Set<string>();
  const seen = new Set<string>();
  for (const c of tree.kids.find((n) => n.tag === "components")?.kids ?? []) {
    const ref = c.attrs["ref"];
    if (!ref) continue;
    if (seen.has(ref)) duplicates.add(ref);
    seen.add(ref);
    if (c.kids.some((n) => n.tag === "property" && n.attrs["name"] === "dnp")) absent.add(ref);
  }
  const links = new Map<string, Edge[]>();
  const pins = new Map<string, string[]>();
  const valid = (s: string) => !!s && !s.startsWith("unconnected-");
  for (const part of parts.values()) {
    const terminals = [...part.pins.entries()];
    for (const [id, p] of terminals) {
      if (!valid(p.net)) continue;
      const names = pins.get(p.net) ?? [];
      if (names.length < 16) names.push(part.ref + "." + id + (p.name ? " (" + p.name + ")" : ""));
      pins.set(p.net, names);
    }
    if (
      duplicates.has(part.ref) ||
      absent.has(part.ref) ||
      !/^(?:R|L|FB)\d+$/i.test(part.ref) ||
      terminals.length !== 2 ||
      /^(?:DNP|DNI|NF|NC|OPEN)$/i.test(part.value.trim())
    )
      continue;
    for (const [, a] of terminals)
      for (const [, b] of terminals) {
        if (!valid(a.net) || !valid(b.net) || a.net === b.net) continue;
        const list = links.get(a.net) ?? [];
        list.push({ ref: part.ref, value: part.value, from: a.net, to: b.net });
        links.set(a.net, list);
      }
  }
  return queries.map((query) => {
    const i = query.pin.lastIndexOf(".");
    const ref = query.pin.slice(0, i);
    const start = parts.get(ref)?.pins.get(query.pin.slice(i + 1))?.net;
    if (i < 1 || !start || !valid(start) || duplicates.has(ref) || absent.has(ref))
      return {
        query,
        status: "unknown",
        reason: "Source pin missing, ambiguous, unassigned or DNP",
      };
    const queue: { net: string; path: Edge[] }[] = [{ net: start, path: [] }];
    const visited = new Set([start]);
    const context = {
      query,
      sourceNet: start,
      neighbors: pins.get(start) ?? [],
      branches: (links.get(start) ?? []).slice(0, 12),
    };
    for (const { net, path } of queue) {
      if (net === query.targetNet)
        return { ...context, status: path.length ? "passive-path" : "direct", path };
      if (path.length >= query.maxHops) continue;
      for (const edge of links.get(net) ?? []) {
        if (visited.has(edge.to)) continue;
        if (visited.size >= 512)
          return { ...context, status: "unknown", reason: "Search exceeded 512 nets" };
        visited.add(edge.to);
        queue.push({ net: edge.to, path: [...path, edge] });
      }
    }
    return {
      ...context,
      status: "unknown",
      reason: "No supported path within hop limit. Inspect adjacent pins and active devices.",
    };
  });
}
export function traceLines(rows: ReturnType<typeof traceNets>) {
  return [
    "Schematic topology only. A passive path can include loads or dividers and does not prove valid bias, voltage or current.",
    ...rows.map((row) =>
      "sourceNet" in row
        ? `${row.query.pin} → ${row.query.targetNet} [${row.status}] ${row.sourceNet ?? ""} ${("path" in row ? row.path : undefined)?.map((e) => `${e.ref} (${e.value}) → ${e.to}`).join(" ") ?? row.reason} | adjacent: ${row.neighbors?.join(", ") ?? "unknown"}`
        : `${row.query.pin} [unknown] ${row.reason}`,
    ),
  ];
}
