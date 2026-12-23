import { boardPartBounds, snapshotFromKicadPcb } from "@fabdesk/board-diff";
import { z } from "zod/v4";
import { ToolError } from "../registry";
import { centers, distance } from "./layout-review";
const ref = z.string().min(1),
  refs = z.array(ref).min(1).max(500);
const point = z.strictObject({ x: z.number(), y: z.number() });
export const relativePlacement = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("near"), reference: ref, anchor: ref, offset: point }),
  z.strictObject({
    kind: z.literal("grid"),
    refs,
    origin: point,
    pitch: point,
    columns: z.number().int().positive(),
  }),
  z.strictObject({ kind: z.literal("align"), refs, axis: z.enum(["x", "y"]), anchor: ref }),
  z.strictObject({
    kind: z.literal("decoupling"),
    reference: ref,
    anchor: ref,
    pin: ref,
    ground: ref,
    gapMm: z.number().positive().default(0.5),
  }),
]);
export function planPlacement(text: string, plans: z.output<typeof relativePlacement>[]) {
  const { components } = snapshotFromKicadPcb(text);
  function part(ref: string) {
    const found = components.filter((c) => c.ref === ref),
      c = found[0];
    if (found.length !== 1 || !c || c.x === undefined || c.y === undefined)
      throw new ToolError("Unknown or ambiguous placement: " + ref, "invalid_args");
    return { ...c, x: c.x, y: c.y };
  }
  const moves = new Map<string, { x: number; y: number }>();
  function move(reference: string, position: { x: number; y: number }) {
    part(reference);
    if (moves.has(reference) || moves.size >= 500)
      throw new ToolError("Duplicate placement or over 500 moves.", "invalid_args");
    moves.set(reference, position);
    Object.assign(components.find((c) => c.ref === reference)!, position);
  }
  for (const plan of plans) {
    if (plan.kind === "grid") {
      plan.refs.forEach((r, i) =>
        move(r, {
          x: plan.origin.x + (i % plan.columns) * plan.pitch.x,
          y: plan.origin.y + Math.floor(i / plan.columns) * plan.pitch.y,
        }),
      );
      continue;
    }
    const a = part(plan.anchor);
    if (plan.kind === "align") {
      for (const r of plan.refs) {
        const c = part(r);
        move(r, { x: c.x, y: c.y, [plan.axis]: a[plan.axis] });
      }
    } else if (plan.kind === "near")
      move(plan.reference, { x: a.x + plan.offset.x, y: a.y + plan.offset.y });
    else {
      const c = part(plan.reference),
        pin = centers(a).find((p) => p.pin === plan.pin);
      const pads = centers(c),
        supply = pads.find((p) => p.net === pin?.net);
      if (
        !pin?.net ||
        !supply ||
        plan.ground === pin.net ||
        !pads.some((p) => p.net === plan.ground) ||
        a.layer !== c.layer
      )
        throw new ToolError(
          "Expected same-side capacitor on anchor supply and ground.",
          "invalid_args",
        );
      const box = boardPartBounds(a)!,
        cb = boardPartBounds(c)!;
      const candidates = [
        { x: box.minX - plan.gapMm - cb.maxX, y: pin.y - supply.y },
        { x: box.maxX + plan.gapMm - cb.minX, y: pin.y - supply.y },
        { x: pin.x - supply.x, y: box.minY - plan.gapMm - cb.maxY },
        { x: pin.x - supply.x, y: box.maxY + plan.gapMm - cb.minY },
      ];
      const score = (d: { x: number; y: number }) =>
        distance(pin, { x: supply.x + d.x, y: supply.y + d.y });
      const best = candidates
        .sort((l, r) => score(l) - score(r))
        .find(
          (d) =>
            !components.some((other) => {
              if (other.ref === c.ref || other.layer !== c.layer) return false;
              const ob = boardPartBounds(other);
              return (
                ob &&
                cb.minX + d.x < ob.maxX &&
                cb.maxX + d.x > ob.minX &&
                cb.minY + d.y < ob.maxY &&
                cb.maxY + d.y > ob.minY
              );
            }),
        );
      if (!best) throw new ToolError("No clear adjacent capacitor position.", "precondition");
      move(c.ref, { x: c.x + best.x, y: c.y + best.y });
    }
  }
  return [...moves].map(([reference, position]) => ({ reference, position }));
}
