import {
  atoms,
  edit,
  kid,
  kids,
  layout,
  parseSexpr,
  splice,
  type SNode,
} from "@fabdesk/board-workflow";
import type { DrcViolation } from "../services";

function locked(node: SNode) {
  const lock = kid(node, "locked");
  // For `(group "name" ...)` skip index 1 (the group's user-supplied name) so a group literally
  // named "locked" is not treated as a bare KiCad `locked` flag.
  const flags = node[0] === "group" ? node.slice(2) : node.slice(1);
  return flags.includes("locked") || (!!lock && !["no", "false", "0"].includes(String(lock[1])));
}

function groupId(node: SNode): string | undefined {
  return atoms(kid(node, "uuid") ?? kid(node, "id") ?? kid(node, "tstamp"))[0];
}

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
  const protectedIds = new Set<string>();
  const groups = kids(root, "group");
  for (const group of groups) {
    if (!locked(group)) continue;
    const gid = groupId(group);
    if (gid) protectedIds.add(gid);
    for (const member of atoms(kid(group, "members"))) protectedIds.add(member);
  }
  for (let changed = true; changed; ) {
    const size = protectedIds.size;
    for (const g of groups) {
      const gid = groupId(g);
      if (gid && protectedIds.has(gid)) {
        for (const id of atoms(kid(g, "members"))) protectedIds.add(id);
      }
    }
    changed = size !== protectedIds.size;
  }

  const removed = [];
  const skippedLocked = [];
  const edits = [];
  for (const { kind, span } of layout.copperItems(text)) {
    const node = parseSexpr(text.slice(...span));
    const id = atoms(kid(node, "uuid") ?? kid(node, "tstamp"))[0];
    const net = netName(node);
    if (!id || !wanted.has(id) || !net || (scope?.length && !scope.includes(net))) continue;
    const item = { id, net, kind };
    if (!approval && (locked(node) || protectedIds.has(id))) {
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
