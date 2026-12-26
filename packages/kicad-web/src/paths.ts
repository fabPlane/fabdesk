import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Where downloads, the exported fab_pcb source, the built app and benchmark boards live: outside
 * git, reused between runs. `FABDESK_KICAD_WEB_CACHE` overrides it.
 */
export function cacheDir(): string {
  const env = process.env["FABDESK_KICAD_WEB_CACHE"];
  return env ? resolve(env) : join(homedir(), ".cache", "fabdesk-kicad-web");
}

/** The fabdesk checkout root (this file is packages/kicad-web/src/paths.ts). */
export const REPO_ROOT = resolve(import.meta.dir, "../../..");
export const FAB_PCB = join(REPO_ROOT, "vendor/fab_pcb");
