/** Semantic copper multisets, independent of item identity, serialization and net codes. */
import { kid, kids, parseSexpr, quotedAtom, type SNode, type SItem } from "../sexpr";
export function netResolver(root: SNode): (node: SNode) => string {
  const codes = new Map(
    kids(root, "net")
      .filter((n) => n.length > 2)
      .map((n) => [String(n[1]), String(n[2])]),
  );
  return (node) => {
    const n = kid(node, "net");
    const name = kid(node, "net_name");
    if (name) return String(name[1] ?? "");
    if (n?.length === 2 && quotedAtom(n, 1)) return String(n[1] ?? "");
    if (n?.length === 2 && n[1] === "0") return "";
    return !n
      ? ""
      : n.length > 2
        ? String(n[2])
        : (codes.get(String(n[1])) ??
          (Number(kid(root, "version")?.[1] ?? 20260616) < 20251028 && n[1] === "0"
            ? ""
            : String(n[1] ?? "")));
  };
}
const ignored = new Set(["uuid", "tstamp"]);
export function canonical(node: SNode, omit: ReadonlySet<string> = ignored): string {
  const atom = (v: SItem): string =>
    Array.isArray(v)
      ? canonical(v, omit)
      : JSON.stringify(/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v) ? Number(v) : v);
  const children = node.slice(1).filter((v) => !Array.isArray(v) || !omit.has(String(v[0])));
  const lists = children.filter(Array.isArray).map(atom);
  if (!["pts", "sublayers"].includes(String(node[0]))) lists.sort();
  return `[${JSON.stringify(node[0])},${children
    .filter((v) => !Array.isArray(v))
    .map(atom)
    .join(",")}|${lists.join(",")}]`;
}
export function copperItems(text: string): Map<string, string[]> {
  const root = parseSexpr(text),
    net = netResolver(root),
    out = new Map<string, string[]>();
  for (const kind of ["segment", "via", "arc"])
    for (const raw of kids(root, kind)) {
      let node = raw.filter(
        (v) => !Array.isArray(v) || (v[0] !== "net" && v[0] !== "zone_layer_connections"),
      );
      if (kind === "segment" || kind === "arc") {
        const a = kid(node, "start"),
          b = kid(node, "end");
        if (
          a &&
          b &&
          JSON.stringify(a.slice(1).map(Number)) > JSON.stringify(b.slice(1).map(Number))
        )
          node = node.map((v) =>
            v === a ? ["start", ...b.slice(1)] : v === b ? ["end", ...a.slice(1)] : v,
          );
      }
      // KiCad omits false flags and writes the implicit unlocked state differently across versions.
      node = node.filter(
        (v) =>
          !(
            Array.isArray(v) &&
            ["no", "none"].includes(String(v[1])) &&
            [
              "locked",
              "remove_unused_layers",
              "keep_end_layers",
              "free",
              "tenting",
              "covering",
              "plugging",
              "filling",
              "capping",
            ].includes(String(v[0]))
          ),
      );
      node = node.filter(
        (v) =>
          !(
            Array.isArray(v) &&
            ["covering", "plugging", "tenting"].includes(String(v[0])) &&
            v.slice(1).every((c) => Array.isArray(c) && ["no", "none"].includes(String(c[1])))
          ),
      );
      node = node.map((v) => (v === "locked" ? ["locked", "yes"] : v));
      node = node.map((v) =>
        Array.isArray(v) &&
        ["free", "remove_unused_layers", "keep_end_layers"].includes(String(v[0])) &&
        v.length === 1
          ? [String(v[0]), "yes"]
          : v,
      );
      node = node.map((v) =>
        Array.isArray(v) && v[0] === "teardrops"
          ? v.map((c) =>
              Array.isArray(c) && c[0] === "curve_points"
                ? ["curved_edges", Number(c[1]) > 0 ? "yes" : "no"]
                : c,
            )
          : v,
      );
      node = node.map((v) =>
        Array.isArray(v) &&
        ["tenting", "covering", "plugging"].includes(String(v[0])) &&
        v.slice(1).some((c) => c === "front" || c === "back")
          ? [String(v[0]), ...["front", "back"].map((c) => [c, v.includes(c) ? "yes" : "none"])]
          : v,
      );
      const n = net(raw);
      const items = out.get(n) ?? [];
      items.push(canonical(node));
      out.set(n, items);
    }
  for (const items of out.values()) items.sort();
  return out;
}
export function copperChanges(
  before: string,
  after: string,
): Record<string, { removed: number; added: number }> {
  const a = copperItems(before),
    b = copperItems(after),
    out: Record<string, { removed: number; added: number }> = Object.create(null);
  for (const net of new Set([...a.keys(), ...b.keys()])) {
    const counts = new Map<string, number>();
    for (const s of a.get(net) ?? []) counts.set(s, (counts.get(s) ?? 0) + 1);
    for (const s of b.get(net) ?? []) counts.set(s, (counts.get(s) ?? 0) - 1);
    let removed = 0,
      added = 0;
    for (const n of counts.values()) {
      if (n > 0) removed += n;
      else added -= n;
    }
    if (removed || added) out[net] = { removed, added };
  }
  return out;
}
