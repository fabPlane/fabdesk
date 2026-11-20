/** Board copies refer to one candidate receipt; paths are relative to the copy so projects remain portable. */
import { readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { EditLedger } from "./measurements";

export const EDIT_LEDGER_REFERENCE = "edit-ledger.json";
const missing = (e: NodeJS.ErrnoException): null => {
  if (e.code === "ENOENT") return null;
  throw e;
};

/** Null means a plain board. A broken explicit reference is an error, never a plain-board fallback. */
export async function editLedgerFile(dir: string): Promise<string | null> {
  const raw = await readFile(join(dir, EDIT_LEDGER_REFERENCE), "utf8").catch(missing);
  if (raw === null) return realpath(join(dir, "edit.json")).catch(missing);
  try {
    const ref: unknown = JSON.parse(raw);
    const path = ref && typeof ref === "object" && "ledger" in ref ? ref.ledger : null;
    if (typeof path !== "string" || !path || isAbsolute(path) || basename(path) !== "edit.json")
      throw new Error("expected a relative path to the candidate's edit.json");
    return await realpath(resolve(dir, path));
  } catch (e) {
    throw new Error(
      `FAIL edit contract: invalid edit ledger reference in ${dir}; restore the candidate receipt or re-apply this edit (${e instanceof Error ? e.message : String(e)})`,
    );
  }
}

export async function readEditLedger(dir: string): Promise<EditLedger | null> {
  const file = await editLedgerFile(dir);
  return file ? (JSON.parse(await readFile(file, "utf8")) as EditLedger) : null;
}
