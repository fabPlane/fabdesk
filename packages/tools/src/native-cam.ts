import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  emptyGeometry,
  generateNativeCam,
  geometryHasContent,
  type BoardGeometry,
  type BoardStackup,
  type KicadCompatibilityReport,
} from "@fabdesk/protocol";
import { PROJECT_FILES, ensureDir } from "./fs";
import { ToolError } from "./registry";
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
  const stackup = await loadStackup(dir);
  if (!stackup) return null;
  const geometry = (await loadGeometry(dir)) ?? emptyGeometry(40, 40);
  const { files, report } = generateNativeCam(stackup, geometry);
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

export function nativeCamNeeded(stackup: BoardStackup | null, geometry?: BoardGeometry | null): boolean {
  if (geometry && geometryHasContent(geometry)) return true;
  return (stackup?.copper.length ?? 0) > 32;
}

/** Native CAM when geometry has copper, or the stackup is above the KiCad copper limit. */
export function preferNativeCam(
  stackup: BoardStackup | null,
  geometry: BoardGeometry | null | undefined,
  hasKicadBoard: boolean,
): "native" | "kicad" | "need_geometry" {
  const content = !!geometry && geometryHasContent(geometry);
  const high = (stackup?.copper.length ?? 0) > 32;
  if (content) return "native";
  if (high && hasKicadBoard) return "need_geometry";
  if (high) return "native";
  if (!hasKicadBoard && geometry) return "native";
  return "kicad";
}

export async function resolveNativeCamExport(
  dir: string,
  hasKicadBoard: boolean,
): Promise<{ stackup: BoardStackup; geometry: BoardGeometry } | null> {
  const stackup = await loadStackup(dir);
  const geometry = await loadGeometry(dir);
  const choice = preferNativeCam(stackup, geometry, hasKicadBoard);
  if (choice === "need_geometry") {
    throw new ToolError(
      "This board has more than 32 copper layers. KiCad cannot represent the extra layers. Generate native geometry (coil_generate or traces in board.geometry.json) before export so extra layers are not dropped.",
      "precondition",
    );
  }
  if (choice === "kicad" || !stackup) return null;
  return { stackup, geometry: geometry ?? emptyGeometry(40, 40) };
}

export { PROJECT_FILES };
