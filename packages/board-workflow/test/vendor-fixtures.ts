import { existsSync } from "node:fs";

const fixtures = new URL("../../../vendor/fab_pcb/e2e/fixtures/", import.meta.url);

/** FabPCB pins place public boards either in boards/<name> or directly in fixtures/<name>. */
export function fabPcbFixture(board: string, file: string): URL {
  const candidates = [
    new URL(`boards/${board}/${file}`, fixtures),
    new URL(`${board}/${file}`, fixtures),
  ];
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error(`FabPCB fixture missing; tried ${candidates.map(String).join(", ")}`);
  return found;
}
