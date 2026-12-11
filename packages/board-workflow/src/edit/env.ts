import { identifyEditPairs, type EditPair } from "./pairs";
/** What an edit needs to know about a project: its native board, operation inputs and locked parts. */
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { exists, locateProject } from "../files";
import { readOperationInputs } from "../project-inputs";
import { legacyNetRefs, parseBoard } from "../board";
import type { OperationInputs } from "../operation-input-types";

export interface EditEnv {
  projectDir: string;
  /** Board file, relative to the project folder. */
  pcbName: string;
  stem: string;
  pcbText: string;
  req: OperationInputs;
  pairs?: EditPair[];
  /** Fixed references: footprints locked in the KiCad board. */
  fixed: ReadonlySet<string>;
  /** Interconnect contract entries (`hardware/interconnect-contracts.json` or `.fabdesk/board/interconnect-contracts.json`), when the project has them. */
  contracts: Array<Record<string, unknown>>;
}

export async function loadEditEnv(projectDir: string, pcb?: string): Promise<EditEnv> {
  const files = await locateProject(projectDir, pcb);
  const req = await readOperationInputs(projectDir, pcb);
  let contracts: Array<Record<string, unknown>> = [];
  for (const p of [join(projectDir, "hardware", "interconnect-contracts.json"), join(projectDir, ".fabdesk", "board", "interconnect-contracts.json")]) {
    if (await exists(p)) {
      contracts = (JSON.parse(await readFile(p, "utf8")) as { interfaces?: Array<Record<string, unknown>> }).interfaces ?? [];
      break;
    }
  }
  const pcbText = await readFile(files.pcb, "utf8");
  if (legacyNetRefs(pcbText)) throw new Error('pre-10 KiCad file format: upgrade a checked copy with board_check {"upgrade": true} before editing');
  const fixed = new Set([...parseBoard(pcbText).footprints.values()].filter(f => f.locked).map(f => f.ref));
  const pairs = identifyEditPairs(pcbText, req);
  return {
    projectDir,
    pcbName: relative(projectDir, files.pcb),
    stem: files.stem,
    pcbText,
    pairs,
    req,
    fixed,
    contracts,
  };
}

export const pairsOf = (req: OperationInputs, identified?: EditPair[]): Array<[string, string]> => identified ? identified.map(p => [p.p,p.n]) : Object.values(req.acceptance.net_classes.classes).flatMap((c) => c.pairs ?? []);
