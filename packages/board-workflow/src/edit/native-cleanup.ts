/** Connectivity evidence comes only from KiCad. UUIDs are resolved against the exact board. */
import { createHash } from "node:crypto";
import { kid, parseSexpr, removeSpans, topLevelSpans } from "../sexpr";
import { netResolver } from "./copper-items";
export interface NativeFinding {
  type?: string;
  severity?: string;
  excluded?: boolean;
  items?: Array<{ uuid?: string; description?: string }>;
}
export interface NativeDrc {
  violations?: NativeFinding[];
  unconnected_items?: NativeFinding[];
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
const errorCounts = (d: NativeDrc) => {
  const counts = new Map<string, number>();
  for (const v of live(d.violations))
    if (v.severity === "error")
      counts.set(v.type ?? "unknown", (counts.get(v.type ?? "unknown") ?? 0) + 1);
  return counts;
};
/** Stable unordered endpoint identities, independent of report ordering and open count. */
export const openIdentities = (d: NativeDrc) =>
  new Set(
    live(d.unconnected_items).map((v) =>
      JSON.stringify((v.items ?? []).map((i) => i.uuid ?? i.description ?? "unknown").sort()),
    ),
  );
/** At most eight discovery passes; rejected multi-item batches are retried individually.
 * Rejected identities stay cached until a removal changes the native report. */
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
  const rejected = new Set<string>();
  const passes: Array<{ ms: number; removed: number; kept: boolean }> = [];
  const attempt = async (ids: Set<string>) => {
    const spans = danglingItems(text, report, scope)
      .filter((i) => ids.has(i.identity))
      .flatMap((i) => (i.span ? [i.span] : []));
    if (!spans.length) return false;
    const candidate = removeSpans(text, spans),
      start = Date.now(),
      next = await drc(candidate);
    const errors = errorCounts(report),
      opens = openIdentities(report);
    const safe =
      [...openIdentities(next)].every((id) => opens.has(id)) &&
      [...errorCounts(next)].every(([k, n]) => n <= (errors.get(k) ?? 0));
    passes.push({ ms: Date.now() - start, removed: spans.length, kept: safe });
    if (safe) {
      rejected.clear();
      removed += spans.length;
      text = candidate;
      report = next;
    }
    if (!safe && ids.size === 1) for (const id of ids) rejected.add(id);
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
  return {
    text,
    removed,
    passes,
    evidence: { before: baseline, after: report, board_sha256: boardDigest(text) },
  };
}

/** Full native reports retain UUIDs and endpoint identities; counts cannot authorize deletion. */
export type NativeFileDrc = (board: string, report: string) => Promise<NativeDrc>;
/** Probe exact candidate bytes in the copied project, restoring the candidate if KiCad fails. */
export async function cleanupBoardFile(
  before: string,
  now: string,
  scope: Set<string>,
  file: string,
  drc?: NativeFileDrc,
) {
  if (!drc)
    throw new Error(
      "Native cleanup needs KiCad DRC with item identities; configure the host's nativeDrc and retry this step",
    );
  const { writeFile } = await import("node:fs/promises");
  const run = async (text: string) => {
    await writeFile(file, text);
    return drc(file, file + ".cleanup-drc.json");
  };
  try {
    const baseline = await run(before);
    const result = await nativeCleanup(before, now, scope, baseline, run);
    await writeFile(file, result.text);
    return result;
  } catch (e) {
    await writeFile(file, now);
    throw new Error(
      `Native cleanup failed: ${e instanceof Error ? e.message : e}; restore KiCad DRC and retry this step`,
    );
  }
}
