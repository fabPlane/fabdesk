/** Shared lookup for stages nested under a project. The project itself is not a stage. */
import { editLedgerFile } from "./ledger";
import { readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { parsePlan } from "./plan";
import type { EditLedger } from "./measurements";
export async function findEditContext(
  board: string,
  project: string,
): Promise<{ dir: string; ledger: EditLedger; before: string } | null> {
  let boundary = resolve(project);
  let dir = dirname(resolve(board));
  // External candidates can be standalone stages. Their shared ancestor is not a stage.
  while (relative(boundary, dir).split(/[\\/]/)[0] === "..") {
    const parent = dirname(boundary);
    if (parent === boundary) break;
    boundary = parent;
  }
  while (dir !== boundary) {
    const file = await editLedgerFile(dir);
    const raw = file ? await readFile(file, "utf8") : null;
    if (raw !== null) {
      let ledger: EditLedger;
      try {
        ledger = JSON.parse(raw);
        parsePlan(ledger.plan);
        if (!ledger.applied || !ledger.impact || !Array.isArray(ledger.applied.net_changes))
          throw new Error("missing apply or impact record");
      } catch (e) {
        throw new Error(
          `FAIL edit contract: invalid edit ledger; re-apply this edit (${e instanceof Error ? e.message : String(e)})`,
        );
      }
      const before = await readFile(
        join(dir, "before", relative(dir, resolve(board))),
        "utf8",
      ).catch(() => null);
      if (before === null)
        throw new Error(
          "FAIL edit contract: missing before board for this candidate path. Place the candidate at its original path beside its edit.json or edit-ledger.json receipt, or copy the matching immutable before board into before/ at the same relative path. Nothing was written to the project.",
        );
      return { dir, ledger, before };
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}
