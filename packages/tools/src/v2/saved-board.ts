/** Pure saved-file queries shared by MCP and the network-independent shell CLI. */
import { createHash } from "node:crypto";
import { edit, kid, kids, lastmile, parseSexpr, readBoard, release } from "@fabdesk/board-workflow";
import { z } from "zod/v4";
import { mutationInputObject } from "../registry";
import { drawing, inspectMating } from "./mating-checks";
import { inspectPins, pinCheck, pinScope } from "./pin-checks";

export const pathPairs = z
  .array(
    mutationInputObject({
      p: z.string().min(1),
      n: z.string().min(1),
      viaMm: z.number().nonnegative().optional(),
      pPads: z.array(z.string().min(1)).length(2),
      nPads: z.array(z.string().min(1)).length(2),
    }),
  )
  .min(1)
  .max(20);

export function pathInputs(
  text: string,
  pairs?: z.infer<typeof pathPairs>,
  includeAllLands = false,
) {
  const root = parseSexpr(text);
  if (root[0] !== "kicad_pcb") throw Error("Expected a KiCad PCB");
  const resolve = edit.netResolver(root);
  const arcs = new Set(kids(root, "arc").map(resolve));
  for (const item of [
    ...kids(root, "segment"),
    ...kids(root, "via"),
    ...kids(root, "zone"),
    ...kids(root, "footprint").flatMap((fp) => kids(fp, "pad")),
  ]) {
    const net = kid(item, "net");
    if (net?.length === 2) net[1] = resolve(item);
  }
  const parsed = readBoard(root, { includeAllLands });
  const explicit =
    pairs?.map(({ p, n, pPads, nPads, viaMm }) => ({
      p,
      n,
      ...(viaMm !== undefined ? { viaMm } : {}),
      terminals: { p: pPads, n: nPads },
    })) ?? [];
  return { parsed, arcs, explicit, root };
}

const names = z.array(z.string().min(1)).min(1).max(500);
const request = z.strictObject({
  all: z.boolean().optional(),
  nets: names.optional(),
  references: names.optional(),
  pads: names.optional(),
  paths: z
    .array(
      z.strictObject({
        from: z.string().min(1),
        to: z.string().min(1),
        viaMm: z.number().nonnegative().optional(),
      }),
    )
    .min(1)
    .max(40)
    .optional(),
  pathPairs: pathPairs.optional(),
  pinChecks: z.array(pinCheck).min(1).max(32).optional(),
  mating: z.array(drawing).min(1).max(8).optional(),
});

export function inspectBoardFile(bytes: Buffer, input: unknown) {
  const q = request.parse(input);
  if (q.pathPairs?.some((row) => row.p === row.n))
    throw Error("pathPairs requires two distinct nets");
  const text = bytes.toString("utf8");
  const { parsed, arcs, explicit, root } = pathInputs(text, q.pathPairs, true);
  const nets = new Set(q.nets),
    refs = new Set(q.references),
    pads = new Set(q.pads);
  const selected = parsed.pads.filter(
    (p) => q.all || refs.has(p.ref) || nets.has(p.net) || pads.has(p.ref + "." + p.pad),
  );
  const parts = release.boardParts(root);
  const matches = new Set(selected.map((p) => p.ref));
  const allNets = new Set(
    [...parsed.pads, ...parsed.segments, ...parsed.vias, ...parsed.zones]
      .map((p) => p.net)
      .filter(Boolean),
  );
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    layers: parsed.copperLayers,
    outline: parsed.outline,
    counts: {
      footprints: parts.length,
      pads: parsed.pads.length,
      segments: parsed.segments.length,
      vias: parsed.vias.length,
    },
    ...(q.all || refs.size || nets.size || pads.size
      ? {
          components: parts
            .filter((p) => q.all || refs.has(p.ref) || matches.has(p.ref))
            .map(({ ref, value, lib, flags, side, x, y, rot }) => ({
              ref,
              value,
              lib,
              flags,
              side,
              x,
              y,
              rot,
              locked: parsed.footprints.get(ref)?.locked,
            })),
          pads: selected.map(({ r: _radius, ...pad }) => pad),
          missing: {
            references: [...refs].filter((r) => !parts.some((p) => p.ref === r)),
            nets: [...nets].filter((n) => !allNets.has(n) && !arcs.has(n)),
            pads: [...pads].filter((id) => !selected.some((p) => p.ref + "." + p.pad === id)),
          },
        }
      : {}),
    ...(q.all || nets.size
      ? {
          segments: parsed.segments.filter((s) => q.all || nets.has(s.net)),
          vias: parsed.vias.filter((v) => q.all || nets.has(v.net)),
          arcNets: [...arcs].filter((n) => q.all || nets.has(n)),
          zoneNets: [...new Set(parsed.zones.filter((z) => q.all || nets.has(z.net)).map((z) => z.net))],
        }
      : {}),
    ...(q.paths
      ? {
          paths: q.paths.map(({ from, to, viaMm }) => {
            const endpoints = [from, to];
            const nets = new Set<string>();
            for (const id of endpoints) {
              const lands = parsed.pads.filter((p) => p.ref + "." + p.pad === id);
              if (lands.length !== 1 || !lands[0]!.net)
                return {
                  pads: endpoints,
                  error: `${id}: expected one pad with a net, found ${lands.length} pad(s)`,
                };
              nets.add(lands[0]!.net);
            }
            if (nets.size !== 1)
              return { pads: endpoints, error: "Endpoints are on different nets" };
            const [net] = nets;
            if (parsed.zones.some((zone) => zone.net === net))
              return {
                pads: endpoints,
                net,
                error: "Zone copper requires a separate length check",
              };
            return {
              pads: endpoints,
              ...lastmile.measureCheckedPath(
                parsed,
                net!,
                parsed.copperLayers,
                arcs,
                endpoints,
                true,
                viaMm,
              ),
            };
          }),
        }
      : {}),
    ...(q.pathPairs
      ? { pairPaths: lastmile.measurePairPaths(parsed, explicit, parsed.copperLayers, arcs) }
      : {}),
    ...(q.pinChecks ? { pinChecks: inspectPins(text, q.pinChecks), pinScope } : {}),
    ...(q.mating ? { mating: inspectMating(text, q.mating) } : {}),
  };
}
