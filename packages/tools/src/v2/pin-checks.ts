import { footprintProperties, kid, kids, parseSexpr, quotedAtom, readBoard, release } from "@fabdesk/board-workflow";
import { z } from "zod/v4";

const name = z.string().min(1).max(180);
export const pinCheck = z.strictObject({
  pad: name.describe("Exact REF.PAD, e.g. U1.18."),
  net: name.describe("Expected net name."),
  through: z
    .array(name)
    .max(8)
    .optional()
    .describe("Series resistor refs from pad."),
  position: z
    .strictObject({
      x: z.number(),
      y: z.number(),
      toleranceMm: z.number().nonnegative(),
      side: z.enum(["F.Cu", "B.Cu"]),
    })
    .optional()
    .describe(
      "Expected pad center (mm) and side.",
    ),
});

type Check = z.infer<typeof pinCheck>;
type Hop = { ref: string; value: string | null; from: string; to: string };
const usable = (net: string) => net !== "" && !net.startsWith("unconnected-");
export const pinScope =
  "Saved PCB net assignments and pad centers only. Resistor values are labels. Verify routed copper, schematic parity and circuit behavior separately.";

/** Query the exact DRC snapshot. No inference of pin function, resistance or signal direction. */
export function inspectPins(text: string, checks: Check[]) {
  const root = parseSexpr(text);
  if (root[0] !== "kicad_pcb") throw new Error("Expected a KiCad PCB");
  const codes = new Map(
    kids(root, "net")
      .filter((n) => n.length === 3)
      .map((n) => [n[1], n[2]]),
  );
  const invalid = new Set<string>();
  const missingGeometry = new Set<string>();
  const validXY = (point?: (string | unknown[])[]) =>
    !!point &&
    [point[1], point[2]].every(
      (v) => typeof v === "string" && v.trim() && Number.isFinite(Number(v)),
    );
  // Resolve legacy numeric references in memory. A quoted numeric name is literal.
  for (const fp of kids(root, "footprint")) {
    const ref = footprintProperties(fp)["Reference"] ?? "";
    const transform = kid(fp, "transform");
    const origin = transform ? kid(transform, "translate") : kid(fp, "at");
    const rotation = transform ? kid(transform, "rotate")?.[1] : origin?.[3];
    if (
      !validXY(origin) ||
      !["F.Cu", "B.Cu"].includes(String(kid(fp, "layer")?.[1])) ||
      (rotation !== undefined && !Number.isFinite(Number(rotation)))
    )
      missingGeometry.add(ref);
    for (const pad of kids(fp, "pad")) {
      if (!validXY(kid(pad, "at"))) missingGeometry.add(ref);
      const n = kid(pad, "net");
      if (n?.length === 2 && !quotedAtom(n, 1) && /^\d+$/.test(String(n[1]))) {
        const resolved = codes.get(n[1]);
        if (typeof resolved === "string") n[1] = resolved;
        else invalid.add(ref);
      }
    }
  }
  const parts = release.boardParts(root);
  const byRef = new Map<string, release.BomPart>();
  for (const part of parts) {
    if (byRef.has(part.ref)) invalid.add(part.ref);
    byRef.set(part.ref, part);
  }
  const board = readBoard(root);
  const positions = new Map<string, typeof board.pads>();
  for (const pad of board.pads) {
    const key = pad.ref + "." + pad.pad;
    const group = positions.get(key);
    if (group) group.push(pad);
    else positions.set(key, [pad]);
  }
  const resistors = new Map<string, release.BomPart>();
  for (const part of parts) {
    if (
      /^R[0-9]+$/i.test(part.ref) &&
      !invalid.has(part.ref) &&
      release.assembled(part) &&
      part.pads.length === 2 &&
      part.pads.every((p) => usable(p.net)) &&
      part.pads[0]!.n !== part.pads[1]!.n &&
      part.pads[0]!.net !== part.pads[1]!.net
    )
      resistors.set(part.ref, part);
  }
  const hop = (part: release.BomPart, from: string): Hop | undefined => {
    const [a, b] = part.pads;
    const to = a!.net === from ? b!.net : b!.net === from ? a!.net : undefined;
    return to ? { ref: part.ref, value: part.value, from, to } : undefined;
  };
  return checks.map((check) => {
    const split = check.pad.lastIndexOf(".");
    const ref = check.pad.slice(0, split);
    const part = byRef.get(ref);
    const path: Hop[] = [];
    const unknown = (reason: string) => ({ check, path, status: "unknown" as const, reason });
    if (split < 1 || !part || invalid.has(ref))
      return unknown("Missing or ambiguous footprint or unresolved net code");
    const pads = part.pads.filter((p) => p.n === check.pad.slice(split + 1));
    const group = positions.get(check.pad);
    if (!group?.length || pads.length !== group.length || group.some(p => !usable(p.net)))
      return unknown("Missing or unassigned pad");
    if (group.some(p => p.net !== group[0]!.net))
      return unknown("Conflicting nets on physical pads sharing a pin number");
    if (part.flags.includes("dnp")) return unknown("Footprint marked DNP");
    if (check.position && missingGeometry.has(ref))
      return unknown("Incomplete placement coordinates or side");
    const target = check.position;
    const selected = target && group.length > 1
      ? group.filter(p => Math.hypot(p.x - target.x, p.y - target.y) <= target.toleranceMm + 1e-9)
      : group;
    if (target && selected.length !== 1)
      return unknown("Position does not identify a unique physical pad");
    const pad = selected[0]!;
    let net = pad.net;
    const visited = new Set([net]);
    for (const id of check.through ?? []) {
      const resistor = resistors.get(id);
      if (!resistor)
        return unknown(
          `${id} is not a unique fitted two-terminal resistor with distinct assigned nets`,
        );
      const step = hop(resistor, net);
      if (!step)
        return {
          check,
          path,
          status: "mismatch" as const,
          reason: `${id} does not touch ${net}`,
          actualNet: net,
        };
      if (visited.has(step.to)) return unknown("Repeated net in resistor path");
      path.push(step);
      net = step.to;
      visited.add(net);
    }
    const offsetMm = target ? Math.hypot(pad.x - target.x, pad.y - target.y) : undefined;
    const actual = missingGeometry.has(ref) || selected.length !== 1
      ? undefined
      : { x: pad.x, y: pad.y, side: board.footprints.get(ref)!.layer };
    const reasons: string[] = [];
    if (net !== check.net) reasons.push(`found ${net}, expected ${check.net}`);
    if (target && actual && target.side !== actual.side)
      reasons.push(`found ${actual.side}, expected ${target.side}`);
    if (target && offsetMm! > target.toleranceMm + 1e-9)
      reasons.push(`offset ${offsetMm!.toFixed(4)} mm exceeds ${target.toleranceMm} mm`);
    const candidates: Hop[] = [];
    if (net !== check.net)
      for (const r of resistors.values()) {
        const step = hop(r, net);
        if (step?.to === check.net) candidates.push(step);
        if (candidates.length === 5) break;
      }
    return {
      check,
      actual,
      actualNet: net,
      offsetMm,
      path,
      candidates,
      status: reasons.length ? ("mismatch" as const) : ("match" as const),
      reason: reasons.join(", ") || `reaches ${net}`,
    };
  });
}

export function pinLines(rows: ReturnType<typeof inspectPins>) {
  return rows.map((row) => {
    const path = row.path
      .map((h) => `${h.from} — ${h.ref} (${h.value ?? "?"}) → ${h.to}`)
      .join(", ");
    const nearby = "candidates" in row && row.candidates?.map((r) => r.ref).join(", ");
    const at =
      "actual" in row && row.actual && row.check.position
        ? ` at (${row.actual.x.toFixed(4)}, ${row.actual.y.toFixed(4)}) mm on ${row.actual.side}`
        : "";
    return `[PIN ${row.status}] ${row.check.pad}${at}: ${row.reason}${path ? "; " + path : ""}${nearby ? "; resistor links to target: " + nearby : ""}`;
  });
}
