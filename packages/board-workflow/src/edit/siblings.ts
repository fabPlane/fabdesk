import { access } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Marker files, rather than naming guesses, identify terminal cleanup results. */
export async function isCleanupSibling(dir: string): Promise<boolean> {
  for (const name of ["cleanup.json", "cleanup-candidate.json"])
    if (await access(join(dir, name)).then(() => true, () => false)) return true;
  return false;
}

/** Bound each component and remove earlier transformation suffixes before adding an id. */
export function siblingPrefix(dir: string, kind: "cleanup" | "churn"): string {
  const source = basename(dir).replace(/-(?:cleanup|churn)-.*$/, "").slice(0, 48);
  return join(dirname(dir), `${source}-${kind}-`);
}
