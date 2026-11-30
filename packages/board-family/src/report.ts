import type { NetlistFile } from "@fabdesk/protocol";
import type { VariantBuild } from "./build";
import type { FamilyDef } from "./types";

export interface VariantDifference {
  variant: string;
  against: string;
  /** Slots whose block differs from the base variant. */
  slots: string[];
  addedRefs: string[];
  removedRefs: string[];
  /** Same reference, different value, footprint or symbol: a part swap on an unchanged position. */
  changedRefs: string[];
  /** References present in both with the same part. */
  unchangedRefs: number;
  /** Nets that exist in only one of the two, or whose pins differ. */
  changedNets: string[];
  /**
   * Changed nets whose pins differ even among the parts of unchanged slots. Empty means the unchanged
   * slots see the same connectivity in both variants, so their copper can be carried over.
   */
  changedNetsInUnchangedSlots: string[];
  /** References present in both whose placement is the same. */
  placementsKept: number;
  placementsMoved: number;
}

export interface FamilyReport {
  family: string;
  /** Slots that hold the same block, at the same content hash, in every variant. */
  sharedSlots: string[];
  variants: {
    variant: string;
    title: string;
    ok: boolean;
    components: number;
    sharedComponents: number;
    sharedPercent: number;
    nets: number;
    errors: number;
    warnings: number;
  }[];
  differences: VariantDifference[];
}

const netKey = (file: NetlistFile, keep: (ref: string) => boolean = () => true) =>
  new Map(
    file.netlist.nets
      .map(net => [net.name, net.nodes.filter(n => keep(n.ref)).map(n => `${n.ref}.${n.pin}`).sort().join(" ")] as const)
      .filter(([, pins]) => pins !== ""),
  );

const changedNames = (a: Map<string, string>, b: Map<string, string>) =>
  [...new Set([...a.keys(), ...b.keys()])].filter(name => a.get(name) !== b.get(name)).sort();

function difference(base: VariantBuild, other: VariantBuild): VariantDifference {
  const a = new Map(base.netlistFile.netlist.components.map(c => [c.ref, c]));
  const b = new Map(other.netlistFile.netlist.components.map(c => [c.ref, c]));
  const netsA = netKey(base.netlistFile);
  const netsB = netKey(other.netlistFile);
  const pose = (p: { position: { x: number; y: number }; rotationDeg?: number | undefined }) =>
    `${p.position.x},${p.position.y},${p.rotationDeg ?? 0}`;
  const placeA = new Map((base.netlistFile.board?.placements ?? []).map(p => [p.ref, pose(p)]));
  let kept = 0;
  let moved = 0;
  for (const p of other.netlistFile.board?.placements ?? []) {
    const before = placeA.get(p.ref);
    if (before === undefined) continue;
    if (before === pose(p)) kept += 1;
    else moved += 1;
  }
  const slots = [...new Set([...Object.keys(base.lock.slots), ...Object.keys(other.lock.slots)])]
    .filter(slot => other.lock.slots[slot]?.hash !== base.lock.slots[slot]?.hash);
  const unchangedSlotRefs = new Set(
    Object.entries(other.lock.slots).flatMap(([slot, lock]) => (slots.includes(slot) ? [] : lock.refs)),
  );
  const inUnchangedSlot = (ref: string) => unchangedSlotRefs.has(ref);
  const changedRefs = [...b].flatMap(([ref, c]) => {
    const before = a.get(ref);
    const same = before && before.value === c.value && before.footprint === c.footprint
      && before.libSource?.lib === c.libSource?.lib && before.libSource?.part === c.libSource?.part;
    return before && !same ? [ref] : [];
  });
  return {
    variant: other.variant,
    against: base.variant,
    slots,
    addedRefs: [...b.keys()].filter(ref => !a.has(ref)),
    removedRefs: [...a.keys()].filter(ref => !b.has(ref)),
    changedRefs,
    unchangedRefs: [...b.keys()].filter(ref => a.has(ref) && !changedRefs.includes(ref)).length,
    changedNets: changedNames(netsA, netsB),
    changedNetsInUnchangedSlots: changedNames(netKey(base.netlistFile, inUnchangedSlot), netKey(other.netlistFile, inUnchangedSlot)),
    placementsKept: kept,
    placementsMoved: moved,
  };
}

/** Summarise a family build: what every variant shares, and how each differs from the first variant. */
export function familyReport(family: FamilyDef, builds: ReadonlyArray<VariantBuild>): FamilyReport {
  const sharedSlots = Object.keys(family.slots).filter(slot => {
    const hashes = new Set(builds.map(build => build.lock.slots[slot]?.hash));
    return hashes.size === 1 && !hashes.has(undefined);
  });
  const base = builds[0];
  return {
    family: family.id,
    sharedSlots,
    variants: builds.map(build => {
      const components = build.netlistFile.netlist.components.length;
      const sharedComponents = sharedSlots.reduce((sum, slot) => sum + (build.lock.slots[slot]?.refs.length ?? 0), 0);
      return {
        variant: build.variant,
        title: family.variants[build.variant]?.title ?? build.variant,
        ok: build.ok,
        components,
        sharedComponents,
        sharedPercent: components ? Math.round((sharedComponents / components) * 100) : 0,
        nets: build.netlistFile.netlist.nets.length,
        errors: build.issues.filter(i => i.severity === "error").length,
        warnings: build.issues.filter(i => i.severity === "warning").length,
      };
    }),
    differences: base ? builds.slice(1).map(build => difference(base, build)) : [],
  };
}

const list = (items: ReadonlyArray<string>) => (items.length ? items.join(", ") : "none");

/** The report as Markdown, for the file committed next to the generated variants. */
export function familyReportMarkdown(family: FamilyDef, builds: ReadonlyArray<VariantBuild>): string {
  const report = familyReport(family, builds);
  const lines = [
    `# ${family.title}`,
    "",
    `Generated by \`@fabdesk/board-family\` from family \`${family.id}\`. Do not edit; rebuild instead.`,
    "",
    `Slots shared by every variant: ${list(report.sharedSlots)}.`,
    "",
    "| Variant | Selection | Components | In shared slots | Nets | Errors | Warnings |",
    "|---|---|---|---|---|---|---|",
    ...report.variants.map(v => {
      const lock = builds.find(b => b.variant === v.variant)?.lock.slots ?? {};
      const selection = Object.entries(lock).filter(([slot]) => !report.sharedSlots.includes(slot)).map(([slot, s]) => `${slot}: ${s.option}`).join(", ");
      return `| \`${v.variant}\` | ${selection || "-"} | ${v.components} | ${v.sharedComponents} (${v.sharedPercent}%) | ${v.nets} | ${v.errors} | ${v.warnings} |`;
    }),
    "",
  ];
  for (const d of report.differences) {
    lines.push(
      `## \`${d.variant}\` against \`${d.against}\``,
      "",
      `- Slots that differ: ${list(d.slots)}`,
      `- Parts added: ${list(d.addedRefs)}`,
      `- Parts removed: ${list(d.removedRefs)}`,
      `- Parts swapped in place: ${list(d.changedRefs)}`,
      `- Parts unchanged: ${d.unchangedRefs} of ${d.unchangedRefs + d.changedRefs.length + d.addedRefs.length}`,
      `- Nets that differ: ${list(d.changedNets)}`,
      `- Of those, nets that differ among the parts of unchanged slots: ${list(d.changedNetsInUnchangedSlots)}`,
      `- Placements kept: ${d.placementsKept}; moved: ${d.placementsMoved}`,
      "",
    );
  }
  const issues = builds.flatMap(b => b.issues);
  if (issues.length) {
    lines.push("## Issues", "", ...issues.map(i => `- ${i.severity} \`${i.code}\` (${i.variant}${i.slot ? `, ${i.slot}` : ""}): ${i.message}`), "");
  }
  return `${lines.join("\n")}`;
}
