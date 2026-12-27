import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod/v4";
import { BenchEntry, type BenchChange, type BenchReport } from "@fabdesk/protocol";
import {
  savedBenchRevision,
  ToolError,
  withProjectWriterLock,
  writeAtomic,
  type ProjectHandle,
} from "@fabdesk/tools";

const Checklist = z.strictObject({
  projectId: z.string(),
  version: z.uuid().nullable(),
  entries: z.array(BenchEntry),
});

function conflict(): never {
  throw new ToolError(
    "Board or checklist changed. Refresh before recording a reading.",
    "precondition",
  );
}

// Private daemon data. Never include observations in project files, receipts or verification evidence.
export async function benchReport(
  home: string,
  project: ProjectHandle,
  change?: BenchChange,
): Promise<BenchReport> {
  const projectId = project.id;
  const key = createHash("sha256").update(projectId).digest("hex");
  const path = join(home, "bench", key + ".json");
  async function load() {
    const raw = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const list = Checklist.parse(
      raw === null ? { projectId, version: null, entries: [] } : JSON.parse(raw),
    );
    if (list.projectId !== projectId) conflict();
    return list;
  }

  if (change) {
    if (change.projectId !== projectId || project.externalKicad || project.workspaceDir) conflict();
    await withProjectWriterLock(
      project.dir,
      { operation: "bench_checklist", projectId },
      async () => {
        const list = await load();
        const check = async () => {
          if ((await savedBenchRevision(project)) !== change.revision) conflict();
        };
        if (list.version !== change.version) conflict();
        await check();
        if (change.action === "add") {
          list.entries.push({
            id: randomUUID(),
            revision: change.revision,
            reading: change.reading,
          });
        } else {
          const entry = list.entries.find((row) => row.id === change.id);
          if (!entry) conflict();
          if (change.action === "delete")
            list.entries = list.entries.filter((row) => row !== entry);
          else {
            if (entry.revision !== change.revision) conflict();
            entry.reading = change.reading;
          }
        }
        list.version = randomUUID();
        await writeAtomic(path, JSON.stringify(list), check);
      },
    );
  }

  const list = await load();
  const revision = await savedBenchRevision(project);
  return {
    projectId,
    revision,
    version: list.version,
    entries: list.entries.map((entry) => {
      const { actual, source, min, max } = entry.reading;
      if (!revision) return { ...entry, status: "unknown" };
      if (revision !== entry.revision) return { ...entry, status: "stale" };
      if (actual === undefined || !source) return { ...entry, status: "unknown" };
      return { ...entry, status: actual >= min && actual <= max ? "pass" : "fail" };
    }),
  };
}
