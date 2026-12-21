import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseSexpr, kids as children, kid, type SNode as Node } from "../sexpr";
const sexpressions = (s: string) => parseSexpr(`(root ${s})`);
const str = (n: Node, k: string) => String(kid(n, k)?.[1] ?? "");
const netPatternMatches = (p: string, n: string) =>
  new RegExp(
    "^" +
      p
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".") +
      "$",
  ).test(n);
/** Native preferred single-ended widths are floors; actual minimum constraints still win. */
export async function classWidthFloors(
  dir: string,
  stem: string,
  nets: string[],
): Promise<Record<string, number>> {
  if (!nets.length) return {};
  let settings: any;
  try {
    settings = JSON.parse(await readFile(join(dir, `${stem}.kicad_pro`), "utf8"));
  } catch (e) {
    // Match projectPairs: older/missing project metadata must not stop the native router.
    if (e instanceof SyntaxError || (e as NodeJS.ErrnoException).code === "ENOENT") settings = {};
    else throw e;
  }
  const ns = settings?.net_settings ?? {};
  let rules: Node = [];
  try {
    rules = sexpressions(
      (await readFile(join(dir, `${stem}.kicad_dru`), "utf8")).replace(
        /"(?:[^"\\]|\\.)*"|#[^\n]*/g,
        (token) => (token.startsWith("#") ? "" : token),
      ),
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return Object.fromEntries(
    nets.map((net) => {
      const assigned = [ns.netclass_assignments?.[net] ?? []].flat();
      for (const p of ns.netclass_patterns ?? [])
        if (netPatternMatches(p.pattern, net)) assigned.push(p.netclass);
      const classes = (ns.classes ?? []).filter((c: any) =>
        assigned.length ? assigned.includes(c.name) : c.name === "Default",
      );
      const custom = children(rules, "rule").flatMap((rule) => {
        const condition = str(rule, "condition");
        const selector = /^A\.(NetName|NetClass)\s*==\s*'([^']*)'$/.exec(condition);
        if (
          condition &&
          (!selector ||
            (selector[1] === "NetName"
              ? !netPatternMatches(selector[2]!, net)
              : !classes.some((c: any) => c.name === selector[2])))
        )
          return [];
        return children(rule, "constraint")
          .filter((c) => c[1] === "track_width")
          .map((c) => {
            const raw = str(c, "min");
            const value = /^(\d*\.?\d+)(mm|mil|in)?$/.exec(raw);
            return value
              ? Number(value[1]) * (value[2] === "mil" ? 0.0254 : value[2] === "in" ? 25.4 : 1)
              : 0;
          });
      });
      return [
        net,
        Math.max(
          settings?.board?.design_settings?.rules?.min_track_width ?? 0,
          ...classes.map((c: any) => c.track_width ?? 0),
          ...custom,
        ),
      ];
    }),
  );
}
