/** Explicit candidate copper writer ported from split/routing-candidates. */
import { readFile, writeFile } from "node:fs/promises";
import { join, basename, relative } from "node:path";
import { ToolError } from "./registry";
import type { ToolContext } from "./registry";
import { randomUUID } from "node:crypto";
import { z } from "zod/v4";
import { edit, layout, parseBoard, parseSexpr, kid, kids, readRequirements } from "@fabdesk/board-workflow";
export const Draw = z.object({
  tracks: z
    .array(
      z.object({
        net: z.string().min(1),
        layer: z.string().min(1),
        points: z.array(z.array(z.number().finite()).length(2)).min(2),
        width: z.number().positive(),
      }),
    )
    .default([]),
  vias: z
    .array(
      z.object({
        net: z.string().min(1),
        position: z.array(z.number().finite()).length(2),
        diameter: z.number().positive(),
        drill: z.number().positive(),
        layers: z.array(z.string()).length(2),
      }),
    )
    .default([]),
  deleteIds: z.array(z.string().min(1)).default([]),
});
export const Connect = z.object({
  net: z.string().min(1),
  layers: z.array(z.string().min(1)).min(1).optional(),
  width: z.number().positive().optional(),
});
export function manualCopper(text: string, input: z.input<typeof Draw>): string {
  return drawCopper(text,input).text;
}
export function drawCopper(text: string, input: z.input<typeof Draw>) {
  const parsed = Draw.safeParse(input);
  if (!parsed.success) throw new ToolError(`Invalid draw geometry: ${parsed.error.message}. Use finite mm coordinates, positive widths and via sizes, and two via layers.`,"invalid_args");
  const m = parsed.data,
    board = parseBoard(text);
  let out = text;
  const root = parseSexpr(text);
  const resolveNet = edit.netResolver(root);
  const declarations = kids(root, "net");
  const known = new Set([...board.pads, ...board.segments, ...board.vias].map(p => p.net));
  for (const node of [...kids(root,"arc"), ...kids(root,"zone")]) known.add(resolveNet(node));
  for (const n of declarations) known.add(String(n[n.length - 1]));
  const invalid = (message: string): never => {throw new ToolError(message,"invalid_args");};
  const layersHint = `Valid copper layers: ${board.copperLayers.join(", ")}. Use a listed layer in draw.`;
  const legacy = declarations.some(n => n.length > 2);
  const net = (n: string) => {
    if (
      !known.has(n)
    )
      invalid(`Unknown manual copper net: ${n}. Known nets: ${[...known].filter(Boolean).sort().join(", ")}. Use a listed net in draw or change pad nets with a new edit plan.`);
    if (legacy) {
      const declaration = declarations.find(d => resolveNet(["item", ["net", ...d.slice(1)]]) === n);
      if (!declaration) invalid(`Missing numeric net declaration: ${n}. Use a native saved board and retry draw.`);
      return String(declaration![1]);
    }
    return JSON.stringify(n);
  };
  const additions: string[] = [];
  const added: Array<{uuid:string;kind:"segment"|"via"}> = [];
  const uid = (kind:"segment"|"via") => {const uuid=randomUUID(); added.push({uuid,kind});return uuid;};
  for (const t of m.tracks) {
    net(t.net);
    if (!board.copperLayers.includes(t.layer)) invalid(`Unknown copper layer ${t.layer}. ${layersHint}`);
    for (let i = 1; i < t.points.length; i++) {
      const a = t.points[i - 1]!,
        b = t.points[i]!;
      if (a[0] === b[0] && a[1] === b[1]) invalid("Zero length segment. Use different consecutive track points in draw.");
      additions.push(
        `(segment (start ${a.join(" ")}) (end ${b.join(" ")}) (width ${t.width}) (layer ${JSON.stringify(t.layer)}) (net ${net(t.net)}) (uuid "${uid("segment")}"))`,
      );
    }
  }
  for (const v of m.vias) {
    if (
      v.drill >= v.diameter ||
      v.layers[0] === v.layers[1] ||
      v.layers.some((l) => !board.copperLayers.includes(l))
    )
      invalid(`Invalid via: drill must be smaller than diameter and layers must differ. ${layersHint}`);
    additions.push(
      `(via ${v.layers.includes(board.copperLayers[0]!) && v.layers.includes(board.copperLayers.at(-1)!) ? "" : v.layers.some(l => l===board.copperLayers[0] || l===board.copperLayers.at(-1)) ? "blind " : "buried "}(at ${v.position.join(" ")}) (size ${v.diameter}) (drill ${v.drill}) (layers ${v.layers.map((l) => JSON.stringify(l)).join(" ")}) (net ${net(v.net)}) (uuid "${uid("via")}"))`,
    );
  }
  // Native copper spans include arcs; an ID must select exactly one item.
  for (const id of m.deleteIds) {
    const matches = copperSpans(out).filter((x) => x.uuid === id);
    if (matches.length !== 1)
      invalid(`Deletion ${id} matches ${matches.length} copper items; select exactly one segment, via or arc UUID. Use a UUID from drawn or read the candidate board, then retry deleteIds.`);
    const item = matches[0]!;
    out = out.slice(0, item.start) + out.slice(item.end);
  }
  return {text:out.slice(0, out.lastIndexOf(")")) + "\n" + additions.join("\n") + "\n)\n", added};
}
function copperSpans(text: string) {
  const resolve = edit.netResolver(parseSexpr(text));
  return layout.copperItems(text).map(({ span: [start, end] }) => {
    const node = parseSexpr(text.slice(start, end));
    return {
      start,
      end,
      net: resolve(node),
      uuid: String(kid(node, "uuid")?.[1] ?? kid(node, "tstamp")?.[1] ?? ""),
    };
  });
}

/** PR 4's KRT connect path, without its router catalog or temporary ledger mutation. */
export async function connectCandidate(ctx: ToolContext, dir: string, pcb: string, input: z.infer<typeof Connect>) {
  const c = Connect.parse(input);
  const text = await readFile(pcb, "utf8"), board = parseBoard(text);
  if (![...board.pads, ...board.segments, ...board.vias].some(p => p.net === c.net)) throw new Error("Unknown connect net " + c.net);
  if (c.layers?.some(l => !board.copperLayers.includes(l))) throw new Error("Unknown connect copper layer");
  const req = await readRequirements(dir);
  if (!req) throw new Error("Candidate requirements missing; re-apply the edit");
  const { openBench } = await import("./tools/board-lastmile-actions");
  const { host } = await openBench(ctx, join(dir, ".lastmile"), req);
  const out = join(dir, ".lastmile", "connect-" + randomUUID());
  const plan: layout.KrtPlan = {
    merge: "replace", common: ["--escalation", "off", "--no-fix-drc-settings"],
    stages: [{name:"connect-net",tool:"route",args:["--nets",c.net,"--layers",...(c.layers ?? layout.signalLayers(req.acceptance)),...(c.width ? ["--track-width",String(c.width)] : []),"--neckdown-length","0.9","--neckdown-taper-length","0"]}]
  };
  const admission = await host.admit?.("router","board_edit connect",[dir],{engine:"krt"});
  try {
  const r = await layout.routeKrt(host, { placed:dir, out, pcbName:relative(dir,pcb), stem:basename(pcb,".kicad_pcb"), req, plan, score:false, budgetMs:180000, connect:c });
  const routed = await readFile(join(out,"routed-native-names.kicad_pcb"),"utf8").catch(error=>{throw new Error(r.error ?? String(error));});
  // Native merge retains footprints, zones and all non-copper content.
  await writeFile(pcb, layout.replaceCopper(text,routed,new Set([c.net])).text);
  return [r.error ? "KRT saved a partial result: " + r.error : "", ...(r.keep_notices ?? [])].filter(Boolean).join("\n") || undefined;
  } finally { admission?.release(); }
}
