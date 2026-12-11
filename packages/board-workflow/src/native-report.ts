import { compareNativeFindings, hashSaveInput } from "./native-diff";
import type { NativeDrc, NativeFinding } from "./edit/native-cleanup";
export type MeasurementDrc = NativeDrc & { schematic_parity?: NativeFinding[] };
/** Missing categories are unavailable, never measured-empty. */
export function completeNativeReport(d: MeasurementDrc | null | undefined, parity = true): boolean {
  if (
    !d ||
    ![d.violations, d.unconnected_items, ...(parity ? [d.schematic_parity] : [])].every(
      (a) => Array.isArray(a) && a.every((f) => f && typeof f === "object"),
    )
  )
    return false;
  return d.violations!.every(
    (f) =>
      f.excluded === true ||
      (typeof f.type === "string" &&
        ["error", "warning", "exclusion", "ignore"].includes(f.severity ?? "")),
  );
}
export function requireReport(d: MeasurementDrc, parity: boolean) {
  if (!completeNativeReport(d, parity))
    throw new Error(
      "KiCad report evidence incomplete: violations, unconnected_items and requested schematic_parity arrays required",
    );
  return d;
}
export const liveFindings = (xs: NativeFinding[] = []) =>
  xs.filter((x) => !x.excluded && x.severity !== "exclusion");
export function measurementCounts(d: MeasurementDrc) {
  const v = liveFindings(d.violations);
  return {
    errors: v.filter((x) => x.severity === "error").length,
    warnings: v.filter((x) => x.severity === "warning").length,
    unconnected: liveFindings(d.unconnected_items).length,
    parity: liveFindings(d.schematic_parity).length,
  };
}
export function compareMeasurement(before: MeasurementDrc, after: MeasurementDrc) {
  const align = (b: NativeFinding[], a: NativeFinding[]) => {
    const remaining = [...b],
      pending: NativeFinding[] = [];
    for (const f of a) {
      const exact =
        f.type &&
        f.items?.length &&
        f.items.every((i) => i.pos && (i.uuid || i.description || i.net))
          ? remaining.findIndex((x) => hashSaveInput(x) === hashSaveInput(f))
          : -1;
      if (exact >= 0) remaining.splice(exact, 1);
      else pending.push(f);
    }
    return compareNativeFindings(remaining, pending);
  };
  const compare = (b: NativeFinding[], a: NativeFinding[], parity = false) => {
    const byMessage = (x: NativeFinding[], y: NativeFinding[]) => {
      const messages = new Set([...x, ...y].map((f) => f.description ?? ""));
      const added: NativeFinding[] = [],
        uncertain: NativeFinding[] = [];
      for (const message of messages) {
        const c = align(
          x.filter((f) => (f.description ?? "") === message),
          y.filter((f) => (f.description ?? "") === message),
        );
        added.push(...c.added);
        uncertain.push(...c.uncertain);
      }
      return { added, uncertain };
    };
    const c = parity ? byMessage(b, a) : align(b, a),
      reverse = parity ? byMessage(a, b) : align(a, b);
    return {
      ...c,
      present: a.filter((x) => !c.added.includes(x) && !c.uncertain.includes(x)),
      gone: reverse.added,
    };
  };
  // Keep current findings visible when the prior check is missing, without claiming a delta.
  const checked = (b: NativeFinding[] | undefined, a: NativeFinding[] | undefined, parity = false) =>
    Array.isArray(b) && Array.isArray(a)
      ? compare(liveFindings(b), liveFindings(a), parity)
      : {added: [], uncertain: [], present: liveFindings(a), gone: []};
  return {
    errors: checked(before.violations?.filter(x=>x.severity==="error"), after.violations?.filter(x=>x.severity==="error")),
    warnings: checked(before.violations?.filter(x=>x.severity==="warning"), after.violations?.filter(x=>x.severity==="warning")),
    unconnected: checked(before.unconnected_items, after.unconnected_items),
    parity: checked(before.schematic_parity, after.schematic_parity, true),
  };
}
