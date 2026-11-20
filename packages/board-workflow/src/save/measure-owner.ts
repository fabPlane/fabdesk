/** Measurements for explicitly confirmed copper limits. Unsupported rules remain unknown. */
import type { OwnerRule, RuleMeasurement } from "./provenance";
import type { Requirements } from "../requirements";
import { kid, kids, parseSexpr } from "../sexpr";
import { netResolver } from "../edit/copper-items";
import { copperChanges } from "../edit/copper-items";
import { identifyEditPairs, measureEditPair } from "../edit/pairs";
export function measureOwnerRules(
  before: string,
  after: string,
  rules: OwnerRule[],
  sources: Record<string, unknown>,
): Record<string, RuleMeasurement> {
  const out: Record<string, RuleMeasurement> = {};
  if (!rules.some((r) => r.provenance === "owner-confirmed" && r.kind !== "recorded-decision"))
    return out;
  for (const rule of rules) {
    if (rule.provenance !== "owner-confirmed" || rule.kind === "recorded-decision") continue;
    const source = Object.keys(sources)
      .sort((a, b) => b.length - a.length)
      .find((s) => rule.id.startsWith(s + "/"));
    if (!source) continue;
    const keys = rule.id
      .slice(source.length + 1)
      .split("/")
      .map((k) => k.replaceAll("~1", "/").replaceAll("~0", "~"));
    let parent: any = sources[source];
    for (const key of keys.slice(0, -1)) parent = parent?.[key];
    const field = keys.at(-1)!;
    const value = rule.value;
    const nets: string[] = Array.isArray(parent?.nets)
      ? parent.nets
      : Array.isArray(parent?.pairs)
        ? parent.pairs.flat()
        : [];
    const record = (old: unknown, next: unknown, pass: boolean) => {
      out[rule.id] = {
        before: old,
        after: next,
        pass,
        reason: `${rule.source}: confirmed owner ${field}`,
      };
    };
    if (
      ["frozen_nets", "frozen_copper"].includes(field) &&
      Array.isArray(value) &&
      value.every((n) => typeof n === "string")
    ) {
      const delta = copperChanges(before, after);
      record(
        {},
        Object.fromEntries(value.filter((n) => delta[n]).map((n) => [n, delta[n]])),
        value.every((n) => !delta[n]),
      );
    } else if (
      ["track_width_min", "min_width_mm", "track_width"].includes(field) &&
      typeof value === "number" &&
      nets.length
    ) {
      const widths = (text: string) => {
        const root = parseSexpr(text),
          net = netResolver(root);
        return [...kids(root, "segment"), ...kids(root, "arc")]
          .filter((s) => nets.includes(net(s)))
          .map((s) => Number(kid(s, "width")?.[1]));
      };
      const old = widths(before),
        next = widths(after);
      record(
        old,
        next,
        next.every((w) => w >= value - 1e-6),
      );
    } else if (
      ["intra_pair_skew_max_mm", "min_coupled_share", "via_imbalance_max"].includes(field) &&
      typeof value === "number" &&
      Array.isArray(parent?.pairs)
    ) {
      const pairs = identifyEditPairs(before, {
        acceptance: { net_classes: { classes: { confirmed: parent } } },
      } as unknown as Requirements);
      const measured = parent.pairs.map(([p, n]: [string, string]) => {
        const pair = pairs.find((q) => [q.p, q.n].includes(p) && [q.p, q.n].includes(n));
        if (!pair) return null;
        return { before: measureEditPair(before, pair), after: measureEditPair(after, pair) };
      });
      if (measured.some((m: unknown) => m === null)) continue;
      const from = parent.coupling_applies_from_mm ?? 0;
      record(
        measured.map((m: any) => m.before),
        measured.map((m: any) => m.after),
        measured.every((m: any) =>
          field === "min_coupled_share"
            ? Math.max(m.after.p, m.after.n) < from || m.after.coupled >= value
            : field === "intra_pair_skew_max_mm"
              ? m.after.skew <= value
              : m.after.imbalance <= value,
        ),
      );
    }
  }
  return out;
}
