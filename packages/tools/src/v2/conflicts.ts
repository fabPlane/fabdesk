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
  return node.includes("locked") || (!!lock && !["no", "false", "0"].includes(String(lock[1])));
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
  for (const group of groups) if (locked(group)) protectedIds.add(String(kid(group, "uuid")?.[1]));
  for (let changed = true; changed; ) {
    const size = protectedIds.size;
    for (const g of groups)
      if (protectedIds.has(String(kid(g, "uuid")?.[1])))
        for (const id of atoms(kid(g, "members"))) protectedIds.add(id);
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

/** Keep even clean segments of a conflicting net. Routers may rewrite unrelated items on save. */
export function mergeConflictRepair(base: string, routed: string, nets: string[]) {
  const named = layout.nameCopperNets(base).text;
  const candidate = layout.nameCopperNets(routed).text;
  const retained = new Set(
    layout.copperItems(base).map(({ span }) => {
      const node = parseSexpr(base.slice(...span));
      return atoms(kid(node, "uuid") ?? kid(node, "tstamp"))[0];
    }),
  );
  const additions = layout.newCopperItems(named, candidate).filter((raw) => {
    const node = parseSexpr(raw);
    const id = atoms(kid(node, "uuid") ?? kid(node, "tstamp"))[0];
    if (id && retained.has(id)) return false;
    return nets.includes(String(kid(node, "net")?.[1]));
  });
  return additions.length ? layout.appendBeforeClose(base, "\n" + additions.join("\n")) : base;
}
