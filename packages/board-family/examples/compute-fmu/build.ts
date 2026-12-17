/** Writes each variant's `circuit.netlist.json`, `family.lock.json` and placement sketch, and the family report. */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildFamily, familyReportMarkdown } from "../../src/index";
import { computeFmuFamily } from "./family";
import { placementSketchSvg } from "./sketch";

const out = join(import.meta.dir, "variants");
const builds = buildFamily(computeFmuFamily);
for (const build of builds) {
  const dir = join(out, build.variant);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "circuit.netlist.json"), `${JSON.stringify(build.netlistFile, null, 2)}\n`);
  await writeFile(join(dir, "family.lock.json"), `${JSON.stringify(build.lock, null, 2)}\n`);
  await writeFile(join(dir, "placement.svg"), placementSketchSvg(build, computeFmuFamily.variants[build.variant]?.title ?? build.variant));
}
await writeFile(join(out, "README.md"), familyReportMarkdown(computeFmuFamily, builds));
for (const build of builds) console.log(`${build.variant}: ${build.ok ? "ok" : "errors"}, ${build.issues.length} issue(s)`);
