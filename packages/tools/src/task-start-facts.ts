import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { edit, lastmile } from "@fabdesk/board-workflow";
import type { ProjectHandle } from "./registry";
import { readTaskStartBoard } from "./task-checkpoints";

/** Enrich measurements with the retained task board, never infer it from a candidate's last save. */
export async function addTaskStartFacts(project: ProjectHandle, result: edit.EditRunResult) {
  if (!result.diff || !result.candidate) return;
  const start = await readTaskStartBoard(project, relative(project.dir,result.impact.board));
  if (!start) return;
  const before = await readFile(join(result.candidate.dir,"before",relative(result.candidate.dir,result.candidate.pcb)),"utf8");
  const changes = edit.diffBoards(start.text,before);
  result.diff.task_start_checkpoint = start.checkpointId;
  // The project keeps one baseline; its date lets the agent see how old "task start" is.
  result.diff.task_start_at = start.createdAt;
  result.diff.task_start_copper_mm = Object.fromEntries(Object.entries(result.diff.copper_changed_nets).map(([net,[mm]])=>[net,changes.copper_changed_nets[net]?.[0] ?? mm]));
  const pairs = lastmile.pairLengthFigures(start.text,(result.diff.pair_lengths ?? []).map(p=>({p:p.pair[0],n:p.pair[1]})));
  for (const p of result.diff.pair_lengths ?? []) {
    const figure = pairs[p.pair.join(" / ")];
    if (figure && (figure.p_mm !== p.before[0] || figure.n_mm !== p.before[1]))
      p.task_start = figure.p_mm === 0 || figure.n_mm === 0 ? "not connected" : figure.difference_mm;
  }
}
