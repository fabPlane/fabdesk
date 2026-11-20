/** Bounded native evidence cache shared by proof and save reporting. No verdicts cached. */
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hashSaveInput, type edit } from "@fabdesk/board-workflow";
import type { KicadCli } from "./services";
const caches = new WeakMap<object, Map<string, edit.NativeDrc>>();
export const SAVE_DRC_PROFILE = {parity:false,refill:true,allSeverities:false,includeDangling:true,saveBoard:true};
export async function nativeSaveKey(cli: KicadCli, board: string, profile = SAVE_DRC_PROFILE, inputRoot = dirname(board)): Promise<string> {
  const files = await Promise.all(
    [
      board,
      board.replace(/\.kicad_pcb$/, ".kicad_pro"),
      board.replace(/\.kicad_pcb$/, ".kicad_dru"),
    ].map((p) => readFile(p, "utf8").catch(() => null)),
  );
  const libraries: Record<string,string> = {};
  const scan = async (dir:string, rel=""):Promise<void> => {
    for(const e of await readdir(dir,{withFileTypes:true})) {
      if(e.name.startsWith(".") || e.name==="node_modules") continue;
      const path=join(dir,e.name), key=join(rel,e.name);
      if(e.isDirectory()) await scan(path,key);
      else if(e.isFile() && (/\.(kicad_mod|kicad_sym|lib|dcm)$/.test(e.name) || /^(fp|sym)-lib-table$/.test(e.name)))
        libraries[key]=await readFile(path,"utf8");
    }
  };
  await scan(inputRoot);
  return hashSaveInput({ runtime: cli, files, libraries, profile });
}
export function cachedNative(owner: object, key: string) {
  const value = caches.get(owner)?.get(key);
  return value ? structuredClone(value) : undefined;
}
export function rememberNative(owner: object, key: string, raw: edit.NativeDrc) {
  if (
    !Array.isArray(raw.violations) ||
    !Array.isArray(raw.unconnected_items) ||
    raw.violations.some((f) => !f.excluded && !f.severity)
  )
    return;
  let cache = caches.get(owner);
  if (!cache) {
    cache = new Map();
    caches.set(owner, cache);
  }
  cache.delete(key);
  cache.set(key, structuredClone(raw));
  if (cache.size > 32) cache.delete(cache.keys().next().value!);
}
