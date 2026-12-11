/** Neutral KiCad net-name candidates and SI value parsing. */
const PAIR_STYLES: ReadonlyArray<readonly [string, string]> = [
  ["DP", "DN"],
  ["DP", "DM"],
  ["+", "-"],
  ["P", "N"],
  ["P", "M"],
];

const escapeRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\\/-]/g, "\\$&");

function pairCore(name: string): string {
  const net = name.startsWith("Net-(");
  const core = net && name.endsWith(")") ? name.slice(5, -1) : name;
  if (!net) return core;
  return core.replaceAll("{slash}", "/").split("/").pop()!;
}

function beforeLast(s: string, sep: string): string {
  const i = s.lastIndexOf(sep);
  return i < 0 || sep === "" ? s : s.slice(0, i);
}

/** [P, N] pairs by KiCad/KRT suffix rules plus the P/M convention, matched within one style. */
export function findPairs(nets: Iterable<string>): Array<[string, string]> {
  const list = [...nets];
  const used = new Set<string>();
  const pairs: Array<[string, string]> = [];
  for (const [pos, neg] of PAIR_STYLES) {
    const rx = new RegExp(`^(.*?)(${escapeRx(pos)}|${escapeRx(neg)})([\\d_]*)$`, "s");
    const groups = new Map<string, { P?: string; N?: string }>();
    for (const n of list) {
      if (used.has(n)) continue;
      const core = pairCore(n);
      const m = rx.exec(core);
      if (!m) continue;
      const pre = n.startsWith("Net-(") ? n.slice(0, 5) + beforeLast(n.slice(5, -1), core) : "";
      const key = JSON.stringify([pre, m[1], m[3]]);
      const g = groups.get(key) ?? {};
      g[m[2] === pos ? "P" : "N"] = n;
      groups.set(key, g);
    }
    for (const g of groups.values()) {
      if (g.P !== undefined && g.N !== undefined) {
        pairs.push([g.P, g.N]);
        used.add(g.P);
        used.add(g.N);
      }
    }
  }
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return pairs.sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
}

/** '100n', '0.1uF', '4k7', '10K' -> farads or ohms; null when unreadable. */
export function valueSi(v: string | null | undefined): number | null {
  const m = /^\s*([\d.]+)\s*([pnumkKMR]?)(\d*)/.exec(String(v ?? ""));
  if (!m) return null;
  const mult: Record<string, number> = { p: 1e-12, n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, R: 1, "": 1 };
  const x = Number(m[1]! + (m[3] ? "." + m[3] : ""));
  return Number.isFinite(x) ? x * mult[m[2]!]! : null;
}

