/**
 * Filesystem helpers for KiCad 10 compatibility export.
 * Writes only under a new exports/kicad10/<stamp>/ folder; never the original project files.
 */
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import {
  analyzeKicad10Compat,
  formatKicad10CompatMarkdown,
  fingerprintKicadFiles,
  type Kicad10CompatReport,
  type KicadSourceFile,
} from "./kicad10-compat";

export const KICAD10_COMPAT_STORE = ".fabdesk/kicad10-compat";
export const KICAD10_EXPORT_ROOT = join("exports", "kicad10");

const SKIP_DIRS = new Set([
  "exports",
  "renders",
  "sketches",
  "cad",
  "node_modules",
  ".git",
  ".fabdesk",
]);

const SOURCE_EXT = [
  ".kicad_pcb",
  ".kicad_sch",
  ".kicad_pro",
  ".kicad_mod",
  ".kicad_sym",
  ".kicad_dru",
];

/** Project-local 3D models (text). Copied as `kind: "other"`; not rewritten. */
const MODEL_EXT = [".step", ".stp", ".wrl"];

const SOURCE_NAMES = new Set(["fp-lib-table", "sym-lib-table"]);

function shouldCollect(name: string): boolean {
  if (SOURCE_NAMES.has(name)) return true;
  if (SOURCE_EXT.some((ext) => name.endsWith(ext))) return true;
  const lower = name.toLowerCase();
  return MODEL_EXT.some((ext) => lower.endsWith(ext));
}

export type StoredKicad10Report = {
  id: string;
  fingerprint: string;
  createdAt: string;
  report: Kicad10CompatReport;
};

export async function collectKicadProjectFiles(projectDir: string): Promise<KicadSourceFile[]> {
  const files: KicadSourceFile[] = [];
  await walk(projectDir, projectDir, files);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return files;
}

export async function prepareKicad10CompatReport(projectDir: string): Promise<{
  files: KicadSourceFile[];
  converted: KicadSourceFile[];
  report: Kicad10CompatReport;
}> {
  const files = await collectKicadProjectFiles(projectDir);
  const { report, converted } = await analyzeKicad10Compat(files);
  return { files, converted, report };
}

export async function saveKicad10CompatReport(
  projectDir: string,
  report: Kicad10CompatReport,
  id: string,
): Promise<StoredKicad10Report> {
  const stored: StoredKicad10Report = {
    id,
    fingerprint: report.fingerprint,
    createdAt: new Date().toISOString(),
    report,
  };
  const path = join(projectDir, KICAD10_COMPAT_STORE, `${id}.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(stored, null, 2) + "\n");
  return stored;
}

export async function loadKicad10CompatReport(
  projectDir: string,
  id: string,
): Promise<StoredKicad10Report | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    return null;
  }
  try {
    const raw = JSON.parse(
      await readFile(join(projectDir, KICAD10_COMPAT_STORE, `${id}.json`), "utf8"),
    ) as StoredKicad10Report;
    if (!raw || raw.id !== id || typeof raw.fingerprint !== "string" || !raw.report) return null;
    return raw;
  } catch {
    return null;
  }
}

export function kicad10ExportStamp(now = new Date()): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

export async function writeKicad10Export(opts: {
  projectDir: string;
  converted: readonly KicadSourceFile[];
  report: Kicad10CompatReport;
  stamp?: string;
}): Promise<{ outDir: string; files: string[] }> {
  const stamp = opts.stamp ?? kicad10ExportStamp();
  const outDir = join(opts.projectDir, KICAD10_EXPORT_ROOT, stamp);
  await mkdir(outDir, { recursive: true });
  const written: string[] = [];
  for (const file of opts.converted) {
    const dest = join(outDir, file.path.split("/").join(sep));
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, file.text);
    written.push(relative(opts.projectDir, dest).split(sep).join("/"));
  }
  const reportPath = join(outDir, "COMPAT-REPORT.md");
  await writeFile(reportPath, formatKicad10CompatMarkdown(opts.report));
  written.push(relative(opts.projectDir, reportPath).split(sep).join("/"));
  written.sort();
  return { outDir, files: written };
}

export async function assertKicad10ReportFresh(
  projectDir: string,
  stored: StoredKicad10Report,
): Promise<KicadSourceFile[]> {
  const files = await collectKicadProjectFiles(projectDir);
  const fingerprint = await fingerprintKicadFiles(files);
  if (fingerprint !== stored.fingerprint || fingerprint !== stored.report.fingerprint) {
    throw new Kicad10ReportStaleError(
      "The project changed after the compatibility report. Generate a fresh report before exporting.",
    );
  }
  return files;
}

export class Kicad10ReportStaleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Kicad10ReportStaleError";
  }
}

async function walk(root: string, dir: string, out: KicadSourceFile[]): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === "." || name === "..") continue;
    const abs = join(dir, name);
    let info;
    try {
      info = await stat(abs);
    } catch {
      continue;
    }
    if (info.isDirectory()) {
      if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
      await walk(root, abs, out);
      continue;
    }
    if (!info.isFile()) continue;
    if (!shouldCollect(name)) continue;
    const rel = relative(root, abs).split(sep).join("/");
    out.push({ path: rel, text: await readFile(abs, "utf8") });
  }
}
