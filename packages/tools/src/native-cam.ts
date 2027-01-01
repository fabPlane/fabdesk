import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateNativeCam, type BoardGeometry, type BoardStackup, type KicadCompatibilityReport } from "@fabdesk/protocol";
import { PROJECT_FILES, ensureDir } from "./fs";
import { loadGeometry, loadStackup } from "./v2/stackup";

export async function nativeCamSources(dir: string): Promise<{ stackup: BoardStackup; geometry: BoardGeometry } | null> {
  const stackup = await loadStackup(dir);
  const geometry = await loadGeometry(dir);
  if (!stackup || !geometry) return null;
  return { stackup, geometry };
}

export async function writeNativeCam(dir: string, gerbersDir: string, drillDir?: string): Promise<{
  files: string[];
  report: KicadCompatibilityReport;
  copperFiles: number;
} | null> {
  const sources = await nativeCamSources(dir);
  if (!sources) return null;
  const { files, report } = generateNativeCam(sources.stackup, sources.geometry);
  await ensureDir(gerbersDir);
  if (drillDir) await mkdir(drillDir, { recursive: true });
  const written: string[] = [];
  for (const file of files) {
    const folder = file.role === "drill" && drillDir ? drillDir : gerbersDir;
    const abs = join(folder, file.name);
    await writeFile(abs, file.contents);
    written.push(abs);
  }
  return { files: written, report, copperFiles: files.filter((f) => f.role === "copper").length };
}

export function nativeCamNeeded(stackup: BoardStackup | null): boolean {
  return (stackup?.copper.length ?? 0) > 32;
}

export { PROJECT_FILES };
