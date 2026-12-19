/** Read-only presentation history: never use this comparison to judge or save a board. */
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { completeNativeReport, type Measurement, edit } from "@fabdesk/board-workflow";

export async function previousEditMeasurement(
  project: string,
  result: edit.EditRunResult,
): Promise<edit.PreviousEditMeasurement | undefined> {
  if (!result.candidate || !result.proof?.record) return undefined;
  const candidate = resolve(project, result.candidate.dir);
  const json = async (file: string) => {
    try {
      return JSON.parse(await readFile(file, "utf8"));
    } catch {
      return null;
    }
  };
  const index: unknown = await json(join(candidate, ".fabdesk/board/kicad/index.json"));
  if (!Array.isArray(index)) return undefined;
  const current = index.findIndex((m: Measurement) => m?.id === result.proof!.id);
  if (current < 0) return undefined;
  const pcb = index[current].pcb;
  // The receipt names the unedited-copy record. Older receipts can identify that
  // same record by the source board hash, then exclude only its id (not later reversions).
  const origin = result.applied?.before_measurement_id
    ? null
    : await json(join(candidate, "origin.json"));
  const baselineId =
    result.applied?.before_measurement_id ??
    (index[0]?.pcb === pcb &&
    typeof origin?.files?.[pcb] === "string" &&
    index[0].sha256 === origin.files[pcb]
      ? index[0].id
      : undefined);
  const prior = index
    .slice(0, current)
    .reverse()
    .find(
      (m: Measurement) =>
        m?.kind === "kicad" &&
        m.id !== baselineId &&
        typeof m.file === "string" &&
        m.pcb === pcb &&
        !m.changedDuringRun &&
        completeNativeReport(m.report),
    ) as Measurement | undefined;
  if (!prior) return undefined;
  // Retention can remove the matching reply. Never substitute another record's copper measurements.
  const folder = join(project, ".fabdesk/board/replies");
  for (const name of await readdir(folder).catch(() => [])) {
    if (!name.endsWith(".json") || name.endsWith(".plan.json")) continue;
    const reply = await json(join(folder, name));
    if (
      reply?.proof?.id === prior.id &&
      typeof reply.candidate?.dir === "string" &&
      resolve(project, reply.candidate.dir) === candidate &&
      reply.diff
    )
      return { report: prior.report, record: join(candidate, prior.file), diff: reply.diff };
  }
  return { report: prior.report, record: join(candidate, prior.file) };
}
