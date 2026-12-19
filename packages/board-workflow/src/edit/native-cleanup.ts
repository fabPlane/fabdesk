/** Connectivity evidence comes only from KiCad. UUIDs are resolved against the exact board. */
import { createHash } from "node:crypto";
import { kid, parseSexpr, removeSpans, topLevelSpans } from "../sexpr";
import { netResolver } from "./copper-items";
export interface NativeFinding {
  type?: string;
  /** KiCad's own description of the finding (e.g. the required and actual clearance). */
  description?: string;
  severity?: string;
  excluded?: boolean;
  items?: Array<{ uuid?: string; description?: string; pos?: { x: number; y: number }; layer?: string | number; layers?: Array<string | number>; net?: string }>;
}
export interface NativeDrc {
  /** KiCad-saved private board, with filled zone polygons. Never canonical input bytes. */
  filledBoard?: string;
  violations?: NativeFinding[];
  unconnected_items?: NativeFinding[];
  schematic_parity?: NativeFinding[];
}
export const boardDigest = (text: string) => createHash("sha256").update(text).digest("hex");
export interface NativeEvidence {
  before: NativeDrc;
  after: NativeDrc;
  board_sha256: string;
}
const live = (vs: NativeFinding[] = []) => vs.filter((v) => !v.excluded);
export function danglingItems(text: string, report: NativeDrc, scope: Set<string>) {
  const findings = live(report.violations).filter(
    (v) => v.type === "track_dangling" || v.type === "via_dangling",
  );
  if (!findings.length) return [];
  const identities = new Set(findings.flatMap((v) => (v.items ?? []).map((i) => i.uuid)));
  const net = netResolver([
    "kicad_pcb",
    ...topLevelSpans(text, "net").map((s) => parseSexpr(text.slice(s.start, s.end))),
  ]);
  const items = new Map(
    ["segment", "arc", "via"].flatMap((kind) =>
      topLevelSpans(text, kind).flatMap((span) => {
        const raw = text.slice(span.start, span.end),
          id = /\((?:uuid|tstamp)\s+"?([^"\s)]+)/.exec(raw)?.[1];
        if (!id || !identities.has(id)) return [];
        const node = parseSexpr(raw);
        return [
          [
            String(kid(node, "uuid")?.[1] ?? kid(node, "tstamp")?.[1] ?? ""),
            { span, net: net(node) },
          ] as const,
        ];
      }),
    ),
  );
  return live(report.violations)
    .filter((v) => v.type === "track_dangling" || v.type === "via_dangling")
    .flatMap((v) =>
      (v.items ?? []).flatMap((i) => {
        const item = items.get(i.uuid ?? "");
        const net = item?.net ?? [...scope].find((n) => i.description?.includes(`[${n}]`));
        if (!net || !scope.has(net)) return [];
        return [{ net, ...(item ? { span: item.span } : {}), identity: `${net}:${i.uuid}` }];
      }),
    );
}
export function newDangling(
  before: string,
  now: string,
  scope: Set<string>,
  evidence: NativeEvidence,
) {
  if (evidence.board_sha256 !== boardDigest(now))
    throw new Error("DRC evidence does not match candidate bytes");
  const inherited = new Set(danglingItems(before, evidence.before, scope).map((i) => i.identity));
  return danglingItems(now, evidence.after, scope).filter((i) => !inherited.has(i.identity));
}
/** Each live KiCad error by identity (rule plus its items), counted: a removal may not add one, whatever happens to others of its rule. */
const errorIdentities = (d: NativeDrc) => {
  const ids = new Map<string, number>();
  for (const v of live(d.violations))
    if (v.severity === "error") {
      const id = JSON.stringify([v.type ?? "unknown", (v.items ?? []).map((i) => i.uuid ?? `${i.description ?? ""}@${i.pos?.x ?? ""},${i.pos?.y ?? ""}`).sort()]);
      ids.set(id, (ids.get(id) ?? 0) + 1);
    }
  return ids;
};
/** Stable unordered endpoint identities, independent of report ordering and open count. */
export const openIdentities = (d: NativeDrc) =>
  new Set(
    live(d.unconnected_items).map((v) =>
      JSON.stringify((v.items ?? []).map((i) => i.uuid ?? i.description ?? "unknown").sort()),
    ),
  );
/** At most eight discovery passes; rejected multi-item batches are retried individually.
 * Rejections survive discovery; one final retry is allowed only after changes on that net. */
export async function nativeCleanup(
  before: string,
  now: string,
  scope: Set<string>,
  baseline: NativeDrc,
  drc: (text: string) => Promise<NativeDrc>,
) {
  let text = now,
    report = await drc(text),
    removed = 0;
  const inherited = new Set(danglingItems(before, baseline, scope).map((i) => i.identity));
  const rejected = new Map<string, { net: string; version: number; reason: string }>();
  const versions = new Map<string, number>();
  const passes: Array<{ ms: number; removed: number; kept: boolean }> = [];
  const attempt = async (ids: Set<string>) => {
    const items = danglingItems(text, report, scope).filter((i) => ids.has(i.identity));
    const spans = items.flatMap((i) => (i.span ? [i.span] : []));
    if (!spans.length) return false;
    const candidate = removeSpans(text, spans),
      start = Date.now(),
      next = await drc(candidate);
    const errors = errorIdentities(report),
      opens = openIdentities(report);
    const safe =
      [...openIdentities(next)].every((id) => opens.has(id)) &&
      [...errorIdentities(next)].every(([id, n]) => n <= (errors.get(id) ?? 0));
    passes.push({ ms: Date.now() - start, removed: spans.length, kept: safe });
    if (safe) {
      for (const net of new Set(items.filter((i) => i.span).map((i) => i.net)))
        versions.set(net, (versions.get(net) ?? 0) + 1);
      removed += spans.length;
      text = candidate;
      report = next;
    }
    if (!safe && ids.size === 1)
      for (const item of items)
        rejected.set(item.identity, { net: item.net, version: versions.get(item.net) ?? 0,
          reason: [
            ...live(next.unconnected_items).filter(f => !opens.has(JSON.stringify((f.items ?? []).map(i=>i.uuid ?? i.description ?? "unknown").sort()))).map(f=>`removing it opens ${item.net} between ${(f.items ?? []).map(i=>i.description ?? i.uuid ?? "unknown item").join(" and ")}`),
            ...live(next.violations).filter(f=>f.severity === "error" && [...errorIdentities({violations:[f]})].some(([id])=>(errorIdentities(next).get(id) ?? 0) > (errors.get(id) ?? 0))).map(f=>`adds ${f.type ?? "KiCad error"}${f.description ? `: ${f.description}` : ""} (${(f.items ?? []).map(i=>i.description ?? i.uuid ?? "unknown item").join(" / ")})`),
          ].join("; "),
        });
    return safe;
  };
  for (let i = 0; i < 8; i++) {
    const drop = danglingItems(text, report, scope).filter(
      (i) => !inherited.has(i.identity) && !rejected.has(i.identity),
    );
    if (!drop.some((i) => i.span)) break;
    if (await attempt(new Set(drop.map((i) => i.identity)))) continue;
    let progress = false;
    if (drop.length > 1)
      for (const item of drop) if (await attempt(new Set([item.identity]))) progress = true;
    if (!progress) break;
  }
  // A final retry never reopens discovery or clears the rejection history.
  for (const [id, rejection] of rejected)
    if ((versions.get(rejection.net) ?? 0) > rejection.version) await attempt(new Set([id]));
  return {
    text,
    removed,
    passes,
    kept: danglingItems(text, report, scope).map(i=>({net:i.net,uuid:i.identity.slice(i.net.length+1),reason:rejected.get(i.identity)?.reason ?? (inherited.has(i.identity) ? "present before the edit; not selected for removal" : !i.span ? "KiCad UUID not found in the board copper" : "cleanup discovery limit reached; removal not measured")})),
    evidence: { before: baseline, after: report, board_sha256: boardDigest(text) },
  };
}

/** Compact native endpoints, with copper layers resolved by UUID (pads include multilayer spans). */
export function openConnections(text: string, report: NativeDrc) {
  const root = parseSexpr(text), net = netResolver(root);
  const layerNames = new Map((kid(root,"layers")?.slice(1) ?? []).filter(Array.isArray).map(l => [String(l[0]),String(l[1])]));
  const layerName = (l: string | number) => layerNames.get(String(l)) ?? String(l);
  const copperLayers = [...layerNames.values()].filter(l => l.endsWith(".Cu"));
  const index = new Map<string, ReturnType<typeof parseSexpr>>();
  const visit = (node: ReturnType<typeof parseSexpr>) => {
    const id = kid(node,"uuid") ?? kid(node,"tstamp");
    if (id) index.set(String(id[1]),node);
    for (const child of node) if (Array.isArray(child)) visit(child);
  };
  visit(root);
  return live(report.unconnected_items).map(u => ({
    net: (u.items ?? []).map(i => i.uuid ? index.get(i.uuid) : undefined).map(n => n ? net(n) : "").find(Boolean)
      ?? u.items?.find(i=>i.net)?.net ?? /\[([^\]]+)\]/.exec(u.items?.[0]?.description ?? "")?.[1] ?? "?",
    endpoints: (u.items ?? []).map(i => {
      const node = index.get(i.uuid ?? "");
      const layers = node ? (kid(node,"layers")?.slice(1) ?? kid(node,"layer")?.slice(1) ?? []) : i.layers ?? (i.layer !== undefined ? [i.layer] : []);
      return { x: i.pos?.x ?? null, y: i.pos?.y ?? null, layers: layers.flatMap(l => l === "*.Cu" ? copperLayers : [layerName(String(l))]).filter(l => l.endsWith(".Cu")), ...(i.layer !== undefined ? { layer: layerName(i.layer) } : {}) };
    })
  }));
}
