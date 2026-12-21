import { boardPadBoxes, boardPartBounds, type DesignRevision } from "@fabdesk/board-diff";
import { z } from "zod/v4";
import { crossesPart, centers, distance, intersects } from "./layout-review";

const name = z.string().trim().min(1).max(160),
  positive = z.number().positive();
const rated = { source: name, ref: name };
export const requirement = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("block"), name, refs: z.array(name).min(1) }),
  z.strictObject({
    kind: z.literal("rail"),
    net: name,
    budgetA: positive,
    loadsA: z.record(name, z.number().nonnegative()),
  }),
  z.strictObject({
    kind: z.enum(["supply", "capacitor"]),
    ...rated,
    pin: name,
    net: name,
    volts: positive,
    maxV: positive,
  }),
  z.strictObject({
    kind: z.literal("ldo"),
    ...rated,
    inputPin: name,
    outputPin: name,
    inputV: positive,
    outputV: positive,
    amps: positive,
    ambientC: z.number(),
    thetaJA: positive,
    maxC: positive,
  }),
  z.strictObject({
    kind: z.literal("usb"),
    ref: name,
    plusPin: name,
    minusPin: name,
    plusNet: name,
    minusNet: name,
  }),
  z.strictObject({
    kind: z.literal("decoupling"),
    ref: name,
    pin: name,
    cap: name,
    ground: name,
    maxMm: positive,
  }),
  z.strictObject({
    kind: z.enum(["rf", "noCopper"]),
    ref: name,
    marginMm: z.number().nonnegative().default(0),
  }),
]);
type Rule = z.output<typeof requirement>;
export function verifyRequirements(rev: DesignRevision, rules: Rule[]) {
  const sch = rev.schematicIntent,
    pcb = rev.pcbAssignments,
    copper = rev.physicalCopper;
  const part = (ref: string) => {
    const matches = pcb.components.filter((c) => c.ref === ref);
    if (
      matches.length === 1 &&
      ["combined", "kicad-xml"].includes(sch.source) &&
      sch.components.filter((c) => c.ref === ref).length === 1 &&
      !sch.ambiguities.some((a) => a.ref === ref)
    )
      return matches[0];
  };
  const pad = (ref: string, pin: string) => {
    const c = part(ref);
    if (!c) return;
    const pads = centers(c).filter((p) => p.pin === pin);
    const nets = sch.nets.filter((n) => n.nodes.some((p) => p.ref === ref && p.pinNumber === pin));
    if (
      nets.length === 1 &&
      pads.length > 0 &&
      pads[0]?.net &&
      pads.every((p) => p.net === nets[0]?.name) &&
      !pads[0].net.startsWith("unconnected-")
    )
      return { ...pads[0], positions: pads };
  };
  const checks = rules.map((rule) => {
    const result = (level: number, pass: boolean | undefined, actual?: unknown) => ({
      level,
      rule,
      status: pass === undefined ? "unverified" : pass ? "passed" : "blocked",
      actual,
    });
    if (rule.kind === "block")
      return result(
        1,
        rule.refs.every((r) => part(r)) ? true : undefined,
        rule.refs.filter((r) => !part(r)),
      );
    if (rule.kind === "rail") {
      const loads = Object.entries(rule.loadsA),
        sum = loads.reduce((a, [, v]) => a + v, 0);
      const linked =
        loads.length &&
        loads.every(([ref]) => part(ref)?.pads?.some((p) => pad(ref, p.pin)?.net === rule.net));
      return result(1, linked ? sum <= rule.budgetA : undefined, sum);
    }
    const c = part(rule.ref);
    if (!c) return result(1, undefined, "Missing or ambiguous XML/PCB reference");
    switch (rule.kind) {
      case "supply":
      case "capacitor": {
        const p = pad(rule.ref, rule.pin);
        return result(2, p ? p.net === rule.net && rule.volts <= rule.maxV : undefined, p?.net);
      }
      case "ldo": {
        const a = pad(rule.ref, rule.inputPin),
          b = pad(rule.ref, rule.outputPin);
        const junctionC = rule.ambientC + (rule.inputV - rule.outputV) * rule.amps * rule.thetaJA;
        return result(
          2,
          a && b
            ? a.net !== b.net && rule.inputV >= rule.outputV && junctionC <= rule.maxC
            : undefined,
          { junctionC },
        );
      }
      case "usb": {
        const plus = pad(rule.ref, rule.plusPin),
          minus = pad(rule.ref, rule.minusPin);
        return result(
          3,
          plus && minus
            ? plus.net !== minus.net && plus.net === rule.plusNet && minus.net === rule.minusNet
            : undefined,
          { plus: plus?.net, minus: minus?.net },
        );
      }
      case "decoupling": {
        const p = pad(rule.ref, rule.pin),
          cap = part(rule.cap);
        if (!p || !cap) return result(3, undefined);
        const ps = [...new Set(centers(cap).map((q) => q.pin))].map((pin) => pad(rule.cap, pin));
        const d = Math.min(
          ...ps.flatMap((q) =>
            q && q.net === p.net
              ? p.positions.flatMap((a) => q.positions.map((b) => distance(a, b)))
              : [],
          ),
        );
        return result(
          3,
          ps.length && ps.every(Boolean)
            ? p.net !== rule.ground && ps.some((q) => q?.net === rule.ground) && d <= rule.maxMm
            : undefined,
          Number.isFinite(d) ? d : null,
        );
      }
      case "rf":
      case "noCopper": {
        const box = boardPartBounds(c);
        if (!box || !c.pads?.length) return result(4, undefined);
        const pads = boardPadBoxes(c);
        const hits = [
          ...copper.tracks.filter((t) => crossesPart(t, c, box, rule.marginMm, pads)),
          ...copper.vias.filter((v) => intersects(v, v, box, rule.marginMm + v.diameter / 2)),
        ];
        const zones = copper.zones.filter(
          (z) =>
            z.points.length &&
            Math.min(...z.points.map((p) => p.x)) <= box.maxX + rule.marginMm &&
            Math.max(...z.points.map((p) => p.x)) >= box.minX - rule.marginMm &&
            Math.min(...z.points.map((p) => p.y)) <= box.maxY + rule.marginMm &&
            Math.max(...z.points.map((p) => p.y)) >= box.minY - rule.marginMm,
        );
        return result(4, hits.length ? false : zones.length ? undefined : true, {
          hits: hits.map((h) => h.id),
          possibleZones: zones.map((z) => z.id),
        });
      }
    }
  });
  const status = checks.some((c) => c.status === "blocked")
    ? "blocked"
    : checks.some((c) => c.status === "unverified")
      ? "unverified"
      : "passed";
  return {
    checks,
    status,
    scope:
      "Declared ratings and steady-state loads. Keepouts screen tracks and vias against pad bounds on all layers. Overlapping zone bounds need review.",
  } as const;
}
