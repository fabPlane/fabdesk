import {
  atoms,
  edit,
  kid,
  layout,
  parseSexpr,
  splice,
} from "@fabdesk/board-workflow";
import type { DrcViolation } from "../services";

/** Resolve report UUIDs against top-level routed copper only. Never infer a net from DRC prose. */
export function conflictingCopper(
  text: string,
  ids: readonly string[],
  scope?: string[],
  approval?: string,
) {
  const root = parseSexpr(text);
  const netName = edit.netResolver(root);
  const wanted = new Set(ids);
  const isLocked = edit.boardLockResolver(root);

  const removed = [];
  const skippedLocked = [];
  const edits = [];
  for (const { kind, span } of layout.copperItems(text)) {
    const node = parseSexpr(text.slice(...span));
    const id = atoms(kid(node, "uuid") ?? kid(node, "tstamp"))[0];
    const net = netName(node);
    if (!id || !wanted.has(id) || !net || (scope?.length && !scope.includes(net))) continue;
    const item = { id, net, kind };
    if (!approval?.trim() && isLocked(node)) {
      skippedLocked.push(item);
      continue;
    }
    const [start, end] = span;
    edits.push({ start, end, text: "" });
    removed.push(item);
  }
  return {
    original: text,
    text: splice(text, edits),
    removed,
    skippedLocked,
    nets: [...new Set(removed.map((i) => i.net))],
  };
}

export function conflictIds(violations: DrcViolation[]) {
  return [
    ...new Set(
      violations
        .filter((v) => v.rule === "shorting_items" && v.severity !== "exclusion")
        .flatMap((v) => [...v.objectIds, ...v.items.flatMap((i) => (i.uuid ? [i.uuid] : []))]),
    ),
  ];
}

/** Preserve all non-repaired nets byte-for-byte while cleanly accepting the router's replacement for repaired nets. */
export function mergeConflictRepair(base: string, routed: string, nets: string[]) {
  if (!nets.length) return base;
  return layout.replaceCopper(base, routed, new Set(nets)).text;
}
