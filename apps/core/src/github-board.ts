import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { GitHubBoardRevision } from "@fabdesk/protocol";
import { inspectOwnedProjectFile } from "@fabdesk/tools";
import { defaultGit } from "./finish-it-git";

const maxBoardBytes = 64 * 1024 * 1024;

export async function exactGitHubBoard(dir: string, board: GitHubBoardRevision) {
  // Resolve the requested tree entry locally. Inspection must not fetch or change a checkout.
  const expected = await defaultGit(["rev-parse", "--verify", `${board.commit}:${board.path}`], {
    cwd: dir,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" },
  });
  if (expected.exitCode !== 0 || !/^[a-f0-9]{40}$/.test(expected.stdout.trim())) return null;
  const file = await inspectOwnedProjectFile(dir, board.path, maxBoardBytes, false, true).catch(() => null);
  if (!file?.data) return null;
  const blob = createHash("sha1").update(`blob ${file.bytes}\0`).update(file.data).digest("hex");
  return blob === expected.stdout.trim() ? file : null;
}

export async function githubBoardIsActive(dir: string, sha256: string) {
  const working = await inspectOwnedProjectFile(dir, "board.kicad_pcb", maxBoardBytes).catch(() => null);
  return working?.sha256 === sha256;
}

export async function canPrepareGitHubWorkingBoard(dir: string, path: string) {
  for (const extension of [".kicad_pcb", ".kicad_pro", ".kicad_sch"]) {
    const source = path.replace(/\.kicad_pcb$/i, extension);
    const destination = `board${extension}`;
    const entry = await lstat(join(dir, source)).catch(() => null);
    if (entry && !entry.isFile()) return false;
    if (source !== destination && await lstat(join(dir, destination)).catch(() => null)) return false;
  }
  return true;
}
