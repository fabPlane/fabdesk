import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

declare const FABDESK_COMPILED: boolean | undefined;

// Resolve only application resources. Never infer an executable from a project directory.
export function bundledEngines(env: NodeJS.ProcessEnv) {
  const compiled = typeof FABDESK_COMPILED === "boolean" && FABDESK_COMPILED;
  const resources =
    env.FABDESK_RESOURCES || (compiled ? resolve(dirname(process.execPath), "..") : undefined);
  const manifest =
    env.FABDESK_FP_PCB_BUNDLE || (resources && join(resources, "pcb", "bundle.json"));
  const defaults: NodeJS.ProcessEnv = {};
  if (manifest && existsSync(manifest)) {
    const root = dirname(resolve(manifest));
    const bundle = JSON.parse(readFileSync(manifest, "utf8"));
    function asset(value: unknown) {
      if (typeof value !== "string" || !value) return;
      const path = resolve(root, value);
      return existsSync(path) ? path : undefined;
    }
    const footprints = asset(bundle.footprints);
    const symbols = asset(bundle.symbols);
    const jar = asset(bundle.freerouting?.jar);
    const java = asset(bundle.freerouting?.java);
    if (footprints && !env.KICAD_FOOTPRINT_DIR) defaults.KICAD_FOOTPRINT_DIR = footprints;
    if (symbols && !env.KICAD_SYMBOL_DIR) defaults.KICAD_SYMBOL_DIR = symbols;
    if (jar && !env.FREEROUTING_JAR) {
      defaults.FREEROUTING_JAR = jar;
      defaults.FABDESK_BUNDLED_FREEROUTING_VERSION = bundle.freerouting.version || "bundled";
    }
    if (java && !env.FP_PCB_JAVA && !env.FREEROUTING_JAVA && !env.FABDESK_FREEROUTING_JAVA)
      defaults.FABDESK_FREEROUTING_JAVA = java;
  }
  return { resources, manifest, defaults };
}
