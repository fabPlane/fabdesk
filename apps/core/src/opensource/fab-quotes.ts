import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { ASSEMBLY_MANIFEST_PATH, FabQuoteArchive, OutputRevision, type FabQuoteRevision } from "@fabdesk/protocol";
import { inspectOwnedProjectFile, publicationInProgress } from "@fabdesk/tools";

const MAX_INPUT_BYTES = 128 * 1024 * 1024;
export const DEFAULT_QUOTE_ARCHIVE = "exports/fabrication.zip";

export function fabQuoteArchivePaths(files: readonly { path: string }[]): string[] {
  return [...new Set(files.flatMap(({ path }) => FabQuoteArchive.safeParse(path).success ? [path] : []))].sort();
}

async function isAssembly(root: string): Promise<boolean> {
  try {
    await lstat(join(root, ASSEMBLY_MANIFEST_PATH));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function readEvidence(root: string, path: string, inspect: typeof inspectOwnedProjectFile): Promise<unknown> {
  try {
    const file = await inspect(root, path, 2 * 1024 * 1024, true);
    return JSON.parse(file.text ?? "");
  } catch {
    return null;
  }
}

async function hasBoardProvenance(root: string, projectId: string, rev: FabQuoteRevision, inspect: typeof inspectOwnedProjectFile): Promise<boolean> {
  const { boardSha256, archivePath, archiveSha256 } = rev;
  if (archivePath.endsWith("-gerbers.zip")) {
    const manifest = await readEvidence(root, `${dirname(archivePath)}/manifest.json`, inspect) as {
      sources?: { pcb?: unknown }; files?: Record<string, unknown>;
    } | null;
    return manifest?.sources?.pcb === boardSha256 &&
      manifest.files?.[basename(archivePath)] === archiveSha256;
  }

  const parsed = OutputRevision.safeParse(await readEvidence(root, `${archivePath}.revision.json`, inspect));
  if (!parsed.success) return false;
  const receipt = parsed.data;
  if (receipt.projectId !== projectId || receipt.board || receipt.artifact !== archivePath ||
    receipt.artifactSha256 !== archiveSha256 || receipt.basis !== "saved-files") return false;
  const inputs = receipt.inputs.filter(input => input.path.startsWith("exports/gerbers/") && !input.path.endsWith(".inventory.json"));
  if (!inputs.some(input => /\.(?:gbr|gbl|gtl)$/i.test(input.path)) ||
    !inputs.some(input => /\.drl$/i.test(input.path))) return false;
  for (const input of inputs) {
    const cam = OutputRevision.safeParse(await readEvidence(root, `${input.path}.revision.json`, inspect));
    if (!cam.success || cam.data.projectId !== projectId || cam.data.board ||
      cam.data.artifact !== input.path || cam.data.artifactSha256 !== input.sha256 ||
      cam.data.basis !== "pcb" || cam.data.inputs[0]?.sha256 !== boardSha256) return false;
  }
  return true;
}

export async function inspectFabQuoteRevision(
  projectDir: string,
  projectId: string,
  archivePath: string,
  inspect = inspectOwnedProjectFile,
): Promise<FabQuoteRevision | null> {
  if (!FabQuoteArchive.safeParse(archivePath).success) return null;
  try {
    const root = await realpath(projectDir);
    if (await isAssembly(root) || await publicationInProgress(root)) return null;
    const pcb = await inspect(root, "board.kicad_pcb", MAX_INPUT_BYTES);
    const archive = await inspect(root, archivePath, MAX_INPUT_BYTES);
    const revision = { boardSha256: pcb.sha256, archivePath, archiveSha256: archive.sha256 };
    if (!await hasBoardProvenance(root, projectId, revision, inspect)) return null;
    // A normal re-export can replace the ZIP while we read its provenance.
    // Rehash both inputs after those reads; the original digests alone are stale.
    const [boardCheck, archiveCheck] = await Promise.all([
      inspect(root, "board.kicad_pcb", MAX_INPUT_BYTES),
      inspect(root, archivePath, MAX_INPUT_BYTES),
    ]);
    if (!archive.bytes || !pcb.bytes || pcb.sha256 !== boardCheck.sha256 ||
      archive.sha256 !== archiveCheck.sha256 ||
      await isAssembly(root) || await publicationInProgress(root)) return null;
    return revision;
  } catch {
    // Missing, unreadable, and unsafe paths must not be treated as a matching revision.
    return null;
  }
}
