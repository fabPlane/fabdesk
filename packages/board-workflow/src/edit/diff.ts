import {arcLength} from "../lastmile/arc-length";
import {pairLengthFigures, pairLengthChanges, type PairLengthChange} from "../lastmile/pair-facts";
/** Planned vs collateral change: proves the edit changed what the plan said and nothing else (parts, poses, pin nets, copper). */
import { lockedCopperChanges, type LockedCopperChange } from "./locked-copper";
import { findPairs } from "../net-names";
import { kid, kids, parseSexpr, removeSpans, topLevelSpans, type SNode, type Span } from "../sexpr";
import { copperChanges, netResolver } from "./copper-items";
import type { Segment } from "../board";
import { boardModel } from "./impact";
import { round } from "./fmt";
import { scopeNets, type EditLedger } from "./measurements";
import type { ApplyLog } from "./apply";
import type { ImpactReport } from "./impact";

export interface BoardDiff {
  removed: string[];
  added: string[];
  moved: string[];
  pin_net_changed: Array<Record<string, Record<string, [string, string | null]>>>;
  task_start_copper_mm?: Record<string, number>;
  task_start_checkpoint?: string;
  task_start_at?: string;
  copper_changed_nets: Record<string, [number, number]>;
  vias: [number, number];
  locked_copper_changes?: LockedCopperChange[];
  pair_lengths?: Array<PairLengthChange & { measurement?: "pad-to-pad" | "total track length" }>;
}

const length = (s: Segment) => Math.hypot(s.a[0] - s.b[0], s.a[1] - s.b[1]);
export {arcLength} from "../lastmile/arc-length";
/** Track length per net from the file's copper arcs. */
function arcLengths(text: string): Map<string, number> {
  const root = parseSexpr(text) as SNode;
  const net = netResolver(root), out = new Map<string, number>();
  const pt = (n: SNode, k: string) => { const v = kid(n, k); return [Number(v?.[1]), Number(v?.[2])] as [number, number]; };
  for (const arc of kids(root, "arc")) {
    const len = arcLength(pt(arc, "start"), pt(arc, "mid"), pt(arc, "end"));
    if (Number.isFinite(len)) out.set(net(arc), (out.get(net(arc)) ?? 0) + len);
  }
  return out;
}
const sameKeys = (a: Record<string, string>, b: Record<string, string>) => {
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => a[k] === b[k]);
};

export function diffBoards(beforeText: string, afterText: string): BoardDiff {
  const b = boardModel(beforeText, "before").board;
  const a = boardModel(afterText, "after").board;
  const fb = b.footprints, fa = a.footprints;
  const out: BoardDiff = {
    removed: [...fb.keys()].filter((r) => !fa.has(r)).sort(),
    added: [...fa.keys()].filter((r) => !fb.has(r)).sort(),
    locked_copper_changes: lockedCopperChanges(beforeText, afterText),
    moved: [], pin_net_changed: [], copper_changed_nets: Object.create(null), vias: [b.vias.length, a.vias.length],
  };
  for (const r of [...fb.keys()].filter((x) => fa.has(x)).sort()) {
    const x = fb.get(r)!, y = fa.get(r)!;
    if (round(x.x, 4) !== round(y.x, 4) || round(x.y, 4) !== round(y.y, 4) || x.rot !== y.rot || x.layer !== y.layer) out.moved.push(r);
    if (!sameKeys(x.pins, y.pins)) {
      const ch: Record<string, [string, string | null]> = {};
      for (const p of Object.keys(x.pins)) if (x.pins[p] !== y.pins[p]) ch[p] = [x.pins[p]!, y.pins[p] ?? null];
      out.pin_net_changed.push({ [r]: ch });
    }
  }
  const cb = new Map<string, number>(), ca = new Map<string, number>();
  for (const s of b.segments) cb.set(s.net, (cb.get(s.net) ?? 0) + length(s));
  for (const s of a.segments) ca.set(s.net, (ca.get(s.net) ?? 0) + length(s));
  for (const [n, mm] of arcLengths(beforeText)) cb.set(n, (cb.get(n) ?? 0) + mm);
  for (const [n, mm] of arcLengths(afterText)) ca.set(n, (ca.get(n) ?? 0) + mm);
  for (const n of Object.keys(copperChanges(beforeText, afterText))) out.copper_changed_nets[n] = [round(cb.get(n) ?? 0, 2), round(ca.get(n) ?? 0, 2)];
  const pairs = findPairs(new Set([...b.pads, ...a.pads, ...b.segments, ...a.segments].map(p=>p.net))).map(([p,n])=>({p,n}));
  out.pair_lengths = pairLengthChanges(beforeText,afterText,pairLengthFigures(beforeText,pairs),pairLengthFigures(afterText,pairs)).map(p=>({...p,measurement:"total track length"}));
  return out;
}

export interface Churn {
  unplanned_moved: string[];
  planned_parts_moved: string[];
  collateral_nets: number;
  collateral_mm: number;
  collateral_detail: Record<string, [number, number]>;
  planned_nets: number;
}

/** Split a diff into planned and collateral change, from an apply ledger (`edit.json`). */
export function churn(d: BoardDiff, ledger: { applied: ApplyLog; impact: ImpactReport } & Partial<Pick<EditLedger, "scope" | "plan">>): Churn {
  const ap = ledger.applied;
  const mv = ap.moves;
  const imp = ledger.impact;
  const parts = new Set<string>();
  const kinds = ["moved", "carried", "near", "displaced"] as const;
  for (const k of kinds) for (const m of mv?.[k] ?? []) parts.add(m.ref);
  const nets = new Set<string>([...(mv?.cut_nets ?? []), ...(mv?.internal_nets_moved ?? []), ...imp.copper.delete_on_nets, ...imp.copper.prune_on_nets]);
  for (const n of [...(ap.pad_cut?.cut_nets ?? []), ...(ap.landing?.cut_nets ?? []), ...(ap.copper?.nets ?? []), ...(ap.stack?.nets ?? [])]) nets.add(n);
  for (const c of ap.net_changes) {
    nets.add(c.from);
    nets.add(c.to);
  }
  for (const a of imp.adds ?? []) for (const n of Object.values(a["pins"] as Record<string, string>)) nets.add(n);
  for (const [n, v] of Object.entries(imp.nets)) if (v.status.startsWith("reconnect")) nets.add(n);
  for (const k of kinds) for (const m of ap.landing?.[k] ?? []) parts.add(m.ref);
  if (ledger.scope && ledger.plan) { nets.clear(); for (const n of scopeNets(ledger as EditLedger)) nets.add(n); }
  const extra = Object.fromEntries(Object.entries(d.copper_changed_nets).filter(([n]) => !nets.has(n)));
  return {
    unplanned_moved: d.moved.filter((r) => !parts.has(r)).sort(),
    planned_parts_moved: d.moved.filter((r) => parts.has(r)).sort(),
    collateral_nets: Object.keys(extra).length,
    collateral_mm: round(Object.values(extra).reduce((a, [x, y]) => a + Math.abs(y - x), 0), 2),
    collateral_detail: extra,
    planned_nets: nets.size,
  };
}

/** Copper of `nets` in `boardText` replaced by their copper in `sourceText` (nets the edit did not touch). */
export function revertNets(sourceText: string, boardText: string, nets: Iterable<string>): string {
  const want = new Set(nets);
  const pick = (txt: string): Span[] => {
    const net = netResolver(parseSexpr(txt));
    return ["segment", "via", "arc"].flatMap((k) => topLevelSpans(txt, k)).filter(s => want.has(net(parseSexpr(txt.slice(s.start,s.end)))));
  };
  // Items are written in the destination's net form: its numeric code when it keeps a net table (codes may differ from
  // the source's), else the net's name.
  const srcNet = netResolver(parseSexpr(sourceText));
  const dstRoot = parseSexpr(boardText) as SNode;
  const codes = new Map(kids(dstRoot, "net").filter((n) => n.length > 2).map((n) => [String(n[2]), String(n[1])]));
  const quote = (x: string) => `"${x.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  const netForm = (name: string) => {
    if (!codes.size) return `(net ${quote(name)})`;
    const code = codes.get(name);
    if (code === undefined) throw new Error(`net ${name} is not declared on this board; it cannot be restored here`);
    return `(net ${code})`;
  };
  const keep = pick(sourceText).map((s) => {
    const raw = sourceText.slice(s.start, s.end).trim();
    const name = srcNet(parseSexpr(raw));
    return "\n  " + raw.replace(/\(net\s+(?:"(?:[^"\\]|\\.)*"|[^\s()]+)(?:\s+"(?:[^"\\]|\\.)*")?\)/, netForm(name));
  }).join("");
  const dst = removeSpans(boardText, pick(boardText));
  const end = dst.trimEnd().lastIndexOf(")");
  return dst.slice(0, end).trimEnd() + keep + "\n)\n";
}
