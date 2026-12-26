import { captureDesignRevisionFromDirectory } from "@fabdesk/board-diff";
import { realpath } from "node:fs/promises";
import { ProjectManifest } from "@fabdesk/protocol";
import { PROJECT_FILES } from "./fs";
import { inspectOwnedProjectFile, inspectProjectBoardSources } from "./assembly";
import type { ProjectHandle } from "./registry";

// Same canonical saved PCB as single-board Checks. Never fall back to another board.
export async function savedBenchRevision(project: ProjectHandle): Promise<string | null> {
  if (project.externalKicad || project.workspaceDir || project.manifest().ideaDraft) return null;
  try {
    // A cached handle can outlive replacement of the directory at the registered path.
    const file = await inspectOwnedProjectFile(
      await realpath(project.dir),
      PROJECT_FILES.manifest,
      1024 * 1024,
      true,
    );
    const manifest = ProjectManifest.parse(JSON.parse(file.text!));
    if (manifest.id !== project.id || manifest.ideaDraft) return null;
    const selection = await inspectProjectBoardSources(project);
    const board = selection.sources[0];
    if (
      selection.mode !== "single" ||
      board?.status !== "available" ||
      !board.pcbPath ||
      !board.bytes
    )
      return null;
    const revision = await captureDesignRevisionFromDirectory(project.dir, {
      pcbFile: board.pcbPath,
    });
    return revision.sourceFiles.some(
      (file) => file.path === board.pcbPath && file.sha256 === board.pcbSha256,
    )
      ? revision.revisionId
      : null;
  } catch {
    return null;
  }
}
