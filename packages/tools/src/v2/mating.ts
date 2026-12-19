import { edit, loadNetlist, parseBoard, parseSexpr } from "@fabdesk/board-workflow";
import { placementSummary } from "@fabdesk/kicad";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod/v4";
import { inspectPins, pinCheck } from "./pin-checks";
import { jailPath } from "../fs";

export const insertion = z.strictObject({
  ref: z.string().regex(/^[A-Za-z0-9_.-]+$/),
  libraryFile: z
    .string()
    .min(1)
    .describe("Project-relative .kicad_mod matching the schematic footprint."),
  x: z.number(),
  y: z.number(),
  rotation: z.number(),
  pinChecks: z.array(pinCheck).min(1).max(64).optional().describe("Check target pad positions and nets against the proposed pose using independent mating specifications."),
  side: z.enum(["F", "B"]),
});
export async function previewInsertions(
  dir: string,
  pcb: string,
  xml: string,
  requests: z.infer<typeof insertion>[],
) {
  const comps = loadNetlist(xml);
  const refs = new Set(parseBoard(pcb).footprints.keys());
  const added = new Set<string>();
  let candidate = pcb;
  for (const row of requests) {
    if (row.pinChecks?.some((q) => !q.pad.startsWith(row.ref + ".")))
      throw Error("Mating targets must refer to " + row.ref);
    const c = comps.get(row.ref);
    if (!c || refs.has(row.ref) || added.has(row.ref))
      throw Error("Expected one missing schematic reference: " + row.ref);
    if (!row.libraryFile.endsWith(".kicad_mod")) throw Error("Expected a project footprint file");
    const lib = await readFile(await jailPath(dir, row.libraryFile), "utf8");
    const node = parseSexpr(lib);
    if (node[0] !== "footprint" || !c.footprint || c.footprint.split(":").at(-1) !== node[1])
      throw Error("Library footprint differs from schematic for " + row.ref);
    const nets = Object.fromEntries([...c.pins].map(([id, pin]) => [id, pin.net]));
    if (
      !c.pins.size ||
      [c.footprint, c.value, ...Object.values(nets)].some((n) => /["\\\r\n]/.test(n))
    )
      throw Error("Unsupported pin mapping for " + row.ref);
    const fp = edit.boardFootprint(
      lib,
      c.footprint,
      row.x,
      row.y,
      row.rotation,
      row.side,
      { Reference: row.ref, Value: c.value },
      nets,
      [],
      randomUUID(),
    );
    candidate = edit.appendRaw(candidate, "\n  " + fp);
    added.add(row.ref);
  }
  const spatial = placementSummary(candidate);
  const board = parseBoard(candidate);
  const placements = requests.map((row) => {
    const pads = board.pads
      .filter((p) => p.ref === row.ref)
      .map((p) => ({ pad: p.pad, net: p.net, x: p.x, y: p.y }));
    const unmapped = [...comps.get(row.ref)!.pins]
      .filter(([id, pin]) => !pads.some((p) => p.pad === id && p.net === pin.net))
      .map(([id]) => id);
    return { ...row, pads, unmapped };
  });
  return {
    placements,
    checks: inspectPins(candidate, requests.flatMap((r) => r.pinChecks ?? [])),
    overlaps: spatial.overlaps.filter((o) => o.refs.some((r) => added.has(r))),
    outside: spatial.outside.filter((o) => added.has(o.ref)),
    skippedNoCourtyard: spatial.skippedNoCourtyard,
  };
}
