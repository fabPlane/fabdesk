/** Product measurements: native KiCad evidence, independent of generated requirements. */
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { boardHome, designHash, locateProject, readJsonOrNull, writeJsonFile } from "./files";
import { legacyNetRefs } from "./board";
import { compareNativeFindings, hashSaveInput } from "./native-diff";
import { nativeFindingLine } from "./edit/facts";
import type { NativeDrc, NativeFinding } from "./edit/native-cleanup";
export type MeasurementDrc = NativeDrc & { schematic_parity?: NativeFinding[] };
export const liveFindings = (xs: NativeFinding[] = []) =>
  xs.filter((x) => !x.excluded && x.severity !== "exclusion");
export function measurementCounts(d: MeasurementDrc) {
  const v = liveFindings(d.violations);
  return {
    errors: v.filter((x) => x.severity === "error").length,
    warnings: v.filter((x) => x.severity === "warning").length,
    unconnected: liveFindings(d.unconnected_items).length,
    parity: liveFindings(d.schematic_parity).length,
  };
}
export function compareMeasurement(before: MeasurementDrc, after: MeasurementDrc) {
  const align = (b: NativeFinding[], a: NativeFinding[]) => {
    const remaining = [...b],
      pending: NativeFinding[] = [];
    for (const f of a) {
      const exact =
        f.type &&
        f.items?.length &&
        f.items.every((i) => i.pos && (i.uuid || i.description || i.net))
          ? remaining.findIndex((x) => hashSaveInput(x) === hashSaveInput(f))
          : -1;
      if (exact >= 0) remaining.splice(exact, 1);
      else pending.push(f);
    }
    return compareNativeFindings(remaining, pending);
  };
  const compare = (b: NativeFinding[], a: NativeFinding[]) => {
    const c = align(b, a),
      reverse = align(a, b);
    return {
      ...c,
      present: a.filter((x) => !c.added.includes(x) && !c.uncertain.includes(x)),
      gone: reverse.added,
    };
  };
  return {
    errors: compare(
      liveFindings(before.violations).filter((x) => x.severity === "error"),
      liveFindings(after.violations).filter((x) => x.severity === "error"),
    ),
    unconnected: compare(
      liveFindings(before.unconnected_items),
      liveFindings(after.unconnected_items),
    ),
    parity: compare(liveFindings(before.schematic_parity), liveFindings(after.schematic_parity)),
  };
}
export function nativeProof(before: MeasurementDrc | null, after: MeasurementDrc | null) {
  const c = before && after ? compareMeasurement(before, after) : null;
  const failing = c
    ? ["errors", "unconnected"].filter((k) => {
        const x = c[k as "errors" | "unconnected"];
        return x.added.length + x.uncertain.length > 0;
      })
    : ["KiCad DRC of the candidate missing"];
  return {
    mode: "no-regression" as const,
    pass: failing.length === 0,
    failing,
    verdict: !c
      ? failing[0]!
      : `KiCad: ${failing.length ? "new errors or unconnected items" : "no new errors or unconnected items"} versus the saved board`,
    figures: {
      open: after ? measurementCounts(after).unconnected : null,
      drc: { errors: after ? measurementCounts(after).errors : 0 },
      a7: null,
      a8: null,
    },
  };
}
export interface Measurement {
  kind: "kicad";
  id: string;
  at: string;
  pcb: string;
  sha256: string;
  designHash: string;
  report: MeasurementDrc;
  before: MeasurementDrc;
  counts: ReturnType<typeof measurementCounts>;
  comparison: ReturnType<typeof compareMeasurement>;
  parityChecked: boolean;
  changedDuringRun: boolean;
  file: string;
}
export type MeasurementProvider = (o: {
  board: string;
  parity: boolean;
  outFile: string;
}) => Promise<MeasurementDrc>;
export async function measurementHash(dir: string) {
  const h = await designHash(dir);
  return createHash("sha256")
    .update(
      JSON.stringify(
        Object.entries(h.files)
          .filter(([k]) => !k.startsWith(".fabdesk/"))
          .sort(),
      ),
    )
    .digest("hex");
}
export async function readMeasurements(dir: string): Promise<Measurement[]> {
  return (await readJsonOrNull<Measurement[]>(join(boardHome(dir), "kicad/index.json"))) ?? [];
}
export async function runMeasurement(
  dir: string,
  o: { drc: MeasurementProvider; pcb?: string; parity?: boolean; before?: MeasurementDrc },
): Promise<Measurement> {
  const files = await locateProject(dir, o.pcb),
    text = await readFile(files.pcb, "utf8");
  if (legacyNetRefs(text))
    throw new Error('pre-10 KiCad board: use board_check {"upgrade":true} first');
  const pcb = relative(dir, files.pcb),
    hash = await measurementHash(dir),
    index = await readMeasurements(dir),
    parity = o.parity !== false;
  const id = `${Date.now()}-${randomUUID().slice(0, 8)}-${hash.slice(0, 8)}`,
    home = join(boardHome(dir), "kicad");
  await mkdir(home, { recursive: true });
  const report = await o.drc({ board: files.pcb, parity, outFile: join(home, `${id}.drc.json`) });
  let before = o.before;
  if (!before) {
    const points = await readdir(join(dir, ".fabdesk/board-history")).catch(() => [] as string[]);
    const saved = (
      await Promise.all(
        points
          .filter((n) => n.endsWith(".json"))
          .map((n) =>
            readJsonOrNull<{ path: string; date: string; sha256: string; kicadPcb: string }>(
              join(dir, ".fabdesk/board-history", n),
            ),
          ),
      )
    )
      .filter(
        (p) =>
          p?.path === pcb &&
          typeof p.kicadPcb === "string" &&
          createHash("sha256").update(p.kicadPcb.replace(/\r\n/g, "\n")).digest("hex") === p.sha256,
      )
      .sort((a, b) => b!.date.localeCompare(a!.date))[0];
    if (saved) {
      const hit = index.find((e) => e.sha256 === saved.sha256 && e.parityChecked);
      if (hit) before = hit.report;
      else if (saved.kicadPcb === text) before = report;
      else {
        const scratch = await mkdtemp(join(tmpdir(), "kicad-before-"));
        try {
          await cp(dir, scratch, {
            recursive: true,
            filter: (s) =>
              !s.includes("/.fabdesk") && !s.includes("/.git") && !s.includes("/node_modules"),
          });
          const board = join(scratch, pcb);
          await mkdir(dirname(board), { recursive: true });
          await writeFile(board, saved.kicadPcb);
          before = await o.drc({ board, parity: true, outFile: join(scratch, "before.json") });
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      }
    } else before = index.find((e) => e.pcb === pcb)?.report ?? report;
  }
  const entry: Measurement = {
    kind: "kicad",
    id,
    at: new Date().toISOString(),
    pcb,
    sha256: createHash("sha256").update(text).digest("hex"),
    designHash: hash,
    report,
    before,
    counts: measurementCounts(report),
    comparison: compareMeasurement(before, report),
    parityChecked: parity,
    changedDuringRun: hash !== (await measurementHash(dir)),
    file: `.fabdesk/board/kicad/${id}.json`,
  };
  await writeJsonFile(join(dir, entry.file), entry);
  await writeJsonFile(join(home, "index.json"), [...index, entry]);
  return entry;
}
export function measurementLines(m: Measurement): string[] {
  const c = m.counts;
  const lines = [
    `KiCad DRC: ${c.errors} errors, ${c.unconnected} unconnected, ${c.warnings} warnings; before: ${measurementCounts(m.before).errors} errors, ${measurementCounts(m.before).unconnected} unconnected.`,
  ];
  for (const key of ["errors", "unconnected", "parity"] as const) {
    const cmp = m.comparison[key];
    if (key === "parity")
      lines.push(`Schematic parity: ${m.parityChecked ? c.parity : "not checked"} items.`);
    for (const f of [...cmp.present, ...cmp.added, ...cmp.uncertain])
      lines.push(
        `${nativeFindingLine(f)} (${cmp.present.includes(f) ? "present before" : cmp.uncertain.includes(f) ? "identity uncertain" : "new"})`,
      );
    for (const f of cmp.gone) lines.push(`${nativeFindingLine(f)} (gone)`);
  }
  if (m.changedDuringRun) lines.push("Design changed during measurement; run board_check again.");
  lines.push(`Record ${m.id}`);
  return lines;
}
export async function readMeasurementState(dir: string, pcb?: string) {
  const files = await locateProject(dir, pcb).catch(() => null),
    index = await readMeasurements(dir),
    path = files ? relative(dir, files.pcb) : null;
  const hash = await measurementHash(dir),
    last = index.filter((e) => e.pcb === path).at(-1);
  const state = !last
    ? ("none" as const)
    : last.designHash === hash && !last.changedDuringRun
      ? ("current" as const)
      : ("stale" as const);
  return {
    state,
    measurement: last ?? null,
    pass:
      state === "current" &&
      !!last &&
      last.parityChecked &&
      last.counts.errors === 0 &&
      last.counts.unconnected === 0 &&
      last.comparison.parity.added.length + last.comparison.parity.uncertain.length === 0,
  };
}
