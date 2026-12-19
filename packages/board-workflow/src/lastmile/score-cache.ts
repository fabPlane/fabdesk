/** Serialize scoring per folder and cache by all native and edit inputs, including allowance changes. */
import { editLedgerFile } from "../edit/ledger";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { writeJsonFile } from "../files";
import type { Scored } from "./bench";
const pending = new Map<string, Promise<unknown>>();
export async function cachedScore(
  dir: string,
  pcb: string,
  model: string,
  parity: boolean,
  score: () => Promise<Scored>,
): Promise<Scored> {
  if (!(await editLedgerFile(dir))) return score();
  const key = resolve(dir);
  const prior = pending.get(key);
  const task = (async () => {
    await prior?.catch(() => {});
    const fingerprint = async () => {
      const files = [
        pcb,
        "before-native-drc.json",
        ...["kicad_pro", "kicad_dru"].map((ext) => pcb.replace(/\.kicad_pcb$/, `.${ext}`)),
        ...(await readdir(join(dir, "before"), { recursive: true }).catch(() => []))
          .filter((n) => n.endsWith(".kicad_pcb"))
          .map((n) => `before/${n}`),
      ].sort();
      const hash = createHash("sha256").update(model);
      const ledgerFile = await editLedgerFile(dir);
      hash.update(ledgerFile ? await readFile(ledgerFile) : "");
      for (const file of files)
        hash.update(file).update(await readFile(join(dir, file)).catch(() => ""));
      return hash.digest("hex");
    };
    const file = join(dir, ".lastmile", "scored.json");
    const before = await fingerprint();
    if (!parity) {
      const cached = await readFile(file, "utf8").then(
        (t) => JSON.parse(t) as { key: string; score: Scored },
        () => null,
      );
      if (cached?.key === before) return cached.score;
    }
    const result = await score();
    // Never associate evidence measured before an input change with the new inputs.
    if (!parity && await fingerprint() === before) await writeJsonFile(file, { key: before, score: result });
    return result;
  })();
  pending.set(key, task);
  try {
    return await task;
  } finally {
    if (pending.get(key) === task) pending.delete(key);
  }
}
