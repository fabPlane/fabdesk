/** Product measurements: native KiCad evidence, independent of generated requirements. */
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
  boardHome,
  designHash,
  sheetRefs,
  locateProject,
  readJsonOrNull,
  writeJsonFile,
} from "./files";
import { legacyNetRefs } from "./board";
import { nativeFindingLine } from "./edit/facts";
import type { NativeDrc, NativeFinding } from "./edit/native-cleanup";
export * from "./native-report";
import {
  completeNativeReport,
  requireReport,
  measurementCounts,
  compareMeasurement,
  type MeasurementDrc,
} from "./native-report";
export function nativeProof(before: MeasurementDrc | null, after: MeasurementDrc | null) {
  const c =
    completeNativeReport(before) && completeNativeReport(after)
      ? compareMeasurement(before!, after!)
      : null;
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
      open: completeNativeReport(after) ? measurementCounts(after!).unconnected : null,
      drc: completeNativeReport(after) ? { errors: measurementCounts(after!).errors } : {},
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
  /** When the board used as "before" was recorded (ISO date). */
  beforeAt?: string;
  beforeContext?: string;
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
export async function measurementHash(dir: string, pcb?: string, boardText?: string) {
  const h = await designHash(dir);
  const selected = await locateProject(dir, pcb).catch(() => null);
  if (selected)
    for (const file of [
      selected.pcb,
      ...["kicad_pro", "kicad_dru", "kicad_sch"].map((ext) =>
        selected.pcb.replace(/\.kicad_pcb$/, `.${ext}`),
      ),
    ]) {
      const bytes =
        file === selected.pcb && boardText !== undefined
          ? Buffer.from(boardText)
          : await readFile(file).catch(() => null);
      h.files[relative(dir, file)] = bytes
        ? createHash("sha256").update(bytes).digest("hex")
        : "MISSING";
    }
  const queue = selected ? [selected.pcb.replace(/\.kicad_pcb$/, ".kicad_sch")] : [],
    seen = new Set<string>();
  while (queue.length) {
    const file = resolve(queue.shift()!);
    if (seen.has(file)) continue;
    seen.add(file);
    const text = await readFile(file, "utf8").catch(() => null);
    h.files[relative(dir, file)] =
      text === null ? "MISSING" : createHash("sha256").update(text).digest("hex");
    if (text !== null) for (const ref of sheetRefs(text)) queue.push(resolve(dirname(file), ref));
  }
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
  const index =
    (await readJsonOrNull<Measurement[]>(join(boardHome(dir), "kicad/index.json"))) ?? [];
  return index.map((m) =>
    completeNativeReport(m.report) && completeNativeReport(m.before)
      ? {
          ...m,
          counts: measurementCounts(m.report),
          comparison: compareMeasurement(m.before, m.report),
        }
      : m,
  );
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
    hash = await measurementHash(dir, pcb),
    index = await readMeasurements(dir),
    parity = o.parity !== false;
  const id = `${Date.now()}-${randomUUID().slice(0, 8)}-${hash.slice(0, 8)}`,
    home = join(boardHome(dir), "kicad");
  await mkdir(home, { recursive: true });
  const report = requireReport(
    await o.drc({ board: files.pcb, parity, outFile: join(home, `${id}.drc.json`) }),
    parity,
  );
  let before = o.before ? requireReport(o.before, parity) : undefined;
  // "before" for the board itself is the oldest record of it: the board as Fabdesk first saw it (its first KiCad
  // measurement or its oldest saved history point), never its latest save, which is usually this very board.
  let beforeAt: string | undefined;
  let beforeSource = "given by the caller";
  if (!before) {
    const firstMeasured = index.find(
      (e) => e.pcb === pcb && !e.changedDuringRun && completeNativeReport(e.report, parity),
    );
    const points = await readdir(join(dir, ".fabdesk/board-history")).catch(() => [] as string[]);
    const valid = (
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
      .sort((a, b) => a!.date.localeCompare(b!.date));
    const oldestPoint = valid[0];
    // the first measurement's board bytes, when history kept them: measured again with today's project files
    const firstBytes = firstMeasured && valid.find((p) => p!.sha256 === firstMeasured.sha256);
    const firstIsOlder = !!firstMeasured && (!oldestPoint || firstMeasured.at <= oldestPoint.date);
    const saved = firstIsOlder ? firstBytes : oldestPoint;
    if (firstIsOlder && !firstBytes) {
      before = firstMeasured!.report;
      beforeAt = firstMeasured!.at;
      beforeSource = "the first KiCad measurement of this board, with the project files of that time";
    } else if (saved) {
      beforeAt = firstIsOlder ? firstMeasured!.at : saved.date;
      beforeSource = firstIsOlder
        ? "the board as first measured (its saved copy), measured with the current project, custom rules and schematic"
        : "the oldest saved history point of this board, measured with the current project, custom rules and schematic";
      const basis = await measurementHash(dir, pcb, saved.kicadPcb);
      const hit = [...index]
        .reverse()
        .find(
          (e) =>
            e.pcb === pcb &&
            e.designHash === basis &&
            e.sha256 === saved.sha256 &&
            e.parityChecked &&
            !e.changedDuringRun &&
            completeNativeReport(e.report),
        );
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
          before = requireReport(
            await o.drc({ board, parity: true, outFile: join(scratch, "before.json") }),
            true,
          );
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      }
    } else {
      before = report;
      beforeSource = "this measurement (no earlier record of this board)";
    }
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
    ...(beforeAt ? { beforeAt } : {}),
    beforeContext: `Before is ${beforeSource}${beforeAt ? ` (${beforeAt})` : ""}.`,
    counts: measurementCounts(report),
    comparison: compareMeasurement(before, report),
    parityChecked: parity,
    changedDuringRun: hash !== (await measurementHash(dir, pcb)),
    file: `.fabdesk/board/kicad/${id}.json`,
  };
  await writeJsonFile(join(dir, entry.file), entry);
  await writeJsonFile(join(home, "index.json"), [...index, entry]);
  return entry;
}
export function measurementLines(m: Measurement): string[] {
  const c = m.counts;
  const lines = [
    `KiCad DRC: ${c.errors} errors, ${c.unconnected} unconnected, ${c.warnings} warnings; before${m.beforeAt ? ` (board as of ${m.beforeAt})` : ""}: ${measurementCounts(m.before).errors} errors, ${measurementCounts(m.before).unconnected} unconnected, ${measurementCounts(m.before).warnings} warnings.`,
  ];
  lines.push(`Schematic parity: ${m.parityChecked ? c.parity : "not checked"} items.`);
  const groups = Object.values(m.comparison),
    counts = (fs: NativeFinding[]) => {
      const counts = new Map<string, number>();
      for (const f of fs)
        counts.set(f.type ?? "finding", (counts.get(f.type ?? "finding") ?? 0) + 1);
      return [...counts].map(([t, n]) => `${t} ${n}`).join(", ");
    };
  for (const cmp of groups)
    for (const f of [...cmp.added, ...cmp.uncertain])
      lines.push(
        `${nativeFindingLine(f)} (${cmp.uncertain.includes(f) ? "identity uncertain" : "new"})`,
      );
  const gone = groups.flatMap((c) => c.gone),
    present = groups.flatMap((c) => c.present);
  if (gone.length) lines.push(`gone: ${counts(gone)}`);
  if (present.length) lines.push(`present before: ${counts(present)}`);
  if (m.changedDuringRun) lines.push("Design changed during measurement; run board_check again.");
  lines.push(`Record ${m.id}: ${m.file}`);
  return lines;
}
export async function readMeasurementState(dir: string, pcb?: string) {
  const files = await locateProject(dir, pcb).catch(() => null),
    index = await readMeasurements(dir),
    path = files ? relative(dir, files.pcb) : null;
  const hash = await measurementHash(dir, pcb),
    last = index.filter((e) => e.pcb === path).at(-1);
  const state = !last
    ? ("none" as const)
    : completeNativeReport(last.report, last.parityChecked) &&
        last.designHash === hash &&
        !last.changedDuringRun &&
        last.sha256 ===
          (files
            ? createHash("sha256")
                .update(await readFile(files.pcb))
                .digest("hex")
            : null)
      ? ("current" as const)
      : ("stale" as const);
  return {
    state,
    measurement: last ?? null,
    pass:
      state === "current" &&
      !!last &&
      last.parityChecked &&
      completeNativeReport(last.report) &&
      completeNativeReport(last.before) &&
      last.counts.errors === 0 &&
      last.counts.unconnected === 0 &&
      last.comparison.parity.added.length + last.comparison.parity.uncertain.length === 0,
  };
}
