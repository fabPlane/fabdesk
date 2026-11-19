/** Native pair intent, shared by routing quality and edit preservation. */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { findPairs } from "./onboard";
import { parseSexpr, type SNode } from "./sexpr";
type Node = SNode[number];
export type PairDefinition = {
  p: string;
  n: string;
  widthMm?: number | undefined;
  gapMm?: number | undefined;
  skewToleranceMm?: number | undefined;
  source?: "native netclass" | "native diff-pair rule" | "identified by name";
};
const children = (n: SNode, key: string) =>
  n.filter((v): v is SNode => Array.isArray(v) && v[0] === key);
const str = (n: SNode, key: string) => String(children(n, key)[0]?.[1] ?? "");
const parseMany = (text: string): SNode => parseSexpr(`(root ${text})`).slice(1) as SNode;
/** KiCad net-name wildcards are strings, not filesystem paths: * and ? cross / too. */
export function netPatternMatches(pattern: string, net: string) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`).test(net);
}
function pairClassName(name: string, pair: PairDefinition, strictIntent: boolean) {
  if (/(?:^|[^a-z])(?:diff(?:erential)?|pairs?)(?:$|[^a-z])/i.test(name)) return true;
  if (strictIntent) return false;
  const key = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  const stem = pair.p
    .split("/")
    .at(-1)!
    .replace(/(?:_P|\+|P)$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  return (
    !["default", "power", "signal", "signals"].includes(key) &&
    key.length >= 2 &&
    stem.includes(key)
  );
}
/** Preserve routing-quality classification by default. Edits opt into explicit pair intent:
 * broad class patterns and unconditioned diff-pair rules are not edit intent. */
export async function projectPairs(
  dir: string,
  board: { nets: string[] },
  declared: PairDefinition[] = [],
  stem = "board",
  namedCandidates?: Array<{ p: string; n: string }>,
  options: { strictIntent?: boolean } = {},
): Promise<PairDefinition[]> {
  const strictIntent = options.strictIntent ?? false;
  const named = namedCandidates ?? [
    ...declared,
    ...findPairs(board.nets)
      .filter(([p, n]) => !declared.some((d) => d.p === p && d.n === n))
      .map(([p, n]) => ({ p, n })),
  ];
  let settings: any;
  try {
    settings = JSON.parse(await readFile(join(dir, `${stem}.kicad_pro`), "utf8"))?.net_settings;
  } catch {
    /* Older native boards may have no project sidecar; names remain measurable. */
  }
  const classes: Array<{
    name: string;
    diff_pair_width?: number;
    diff_pair_gap?: number;
    priority?: number;
  }> = settings?.classes ?? [];
  let rules: Node[] = [];
  try {
    const text = await readFile(join(dir, `${stem}.kicad_dru`), "utf8");
    rules = parseMany(
      text.replace(/"(?:[^"\\]|\\.)*"|#[^\n]*/g, (token) => (token.startsWith("#") ? "" : token)),
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const forNet = (net: string, pair: PairDefinition) => {
    const exact = settings?.netclass_assignments?.[net];
    const assignments: string[] = exact ? (Array.isArray(exact) ? exact : [exact]) : [];
    const targeted = new Set<string>();
    for (const p of settings?.netclass_patterns ?? []) {
      if (netPatternMatches(p.pattern, net)) assignments.push(p.netclass);
      // A broad assignment (*) is not a pair signal. Require a literal from the pair stem.
      const literal = p.pattern
        .split("/")
        .at(-1)!
        .replace(/[*?]/g, "")
        .replace(/[^a-z0-9]/gi, "");
      const stem = pair.p
        .split("/")
        .at(-1)!
        .replace(/(?:_P|\+|P)$/, "")
        .replace(/[^a-z0-9]/gi, "");
      if (
        literal &&
        stem.includes(literal) &&
        netPatternMatches(p.pattern, pair.p) &&
        netPatternMatches(p.pattern, pair.n)
      )
        targeted.add(p.netclass);
    }
    // Require pair intent in addition to assignment; KiCad writes pair dimensions on Power too.
    return classes
      .filter(
        (c) =>
          assignments.includes(c.name) &&
          (pairClassName(c.name, pair, strictIntent) || (!strictIntent && targeted.has(c.name))),
      )
      .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))[0];
  };
  return named.map((pair) => {
    const explicit = declared.find((p) => p.p === pair.p && p.n === pair.n);
    if (explicit) return explicit;
    const pc = forNet(pair.p, pair),
      nc = forNet(pair.n, pair),
      width = pc?.diff_pair_width ?? nc?.diff_pair_width,
      gap = pc?.diff_pair_gap ?? nc?.diff_pair_gap;
    // Recognize unconditioned rules and simple KiCad net-name/class selectors. Complex
    // expressions remain KiCad's responsibility; never guess that they apply to a pair.
    const nativeRule = children(rules, "rule").some((rule) => {
      if (!children(rule, "constraint").some((c) => String(c[1]).startsWith("diff_pair_")))
        return false;
      const condition = str(rule, "condition");
      if (!condition) return !strictIntent;
      const selector = /^A\.(NetName|NetClass)\s*==\s*'([^']*)'$/.exec(condition);
      if (!selector) return false;
      if (selector[1] === "NetName")
        return [pair.p, pair.n].every((net) => netPatternMatches(selector[2]!, net));
      return [pair.p, pair.n].every((net) => {
        const exact = settings?.netclass_assignments?.[net];
        const assignments: string[] = exact ? [exact].flat() : [];
        for (const p of settings?.netclass_patterns ?? [])
          if (netPatternMatches(p.pattern, net)) assignments.push(p.netclass);
        if (!assignments.length) assignments.push("Default");
        return assignments.includes(selector[2]!);
      });
    });
    return {
      p: pair.p,
      n: pair.n,
      source:
        width !== undefined || gap !== undefined
          ? ("native netclass" as const)
          : nativeRule
            ? ("native diff-pair rule" as const)
            : ("identified by name" as const),
      ...(width !== undefined && width > 0 ? { widthMm: width } : {}),
      ...(gap !== undefined ? { gapMm: gap } : {}),
    };
  });
}
