import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectOwnedProjectFile } from "@fabdesk/tools";
import { inspectFabQuoteRevision } from "./fab-quotes";

test("rejects a fabrication ZIP replaced while its release manifest is being checked", async () => {
  const root = await mkdtemp(join(tmpdir(), "fabdesk-quote-export-"));
  try {
    const release = "exports/release-fixture";
    const archive = `${release}/board-gerbers.zip`;
    const manifest = `${release}/manifest.json`;
    const board = "(kicad_pcb)";
    const oldZip = "first manufacturing package";
    const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
    await mkdir(join(root, release), { recursive: true });
    await writeFile(join(root, "board.kicad_pcb"), board);
    await writeFile(join(root, archive), oldZip);
    await writeFile(join(root, manifest), JSON.stringify({
      sources: { pcb: sha256(board) },
      files: { "board-gerbers.zip": sha256(oldZip) },
    }));
    expect(await inspectFabQuoteRevision(root, "fixture", archive)).toMatchObject({
      boardSha256: sha256(board),
      archiveSha256: sha256(oldZip),
    });

    let exported = false;
    const inspect: typeof inspectOwnedProjectFile = async (...args) => {
      const result = await inspectOwnedProjectFile(...args);
      // Complete an ordinary atomic export after the candidate ZIP and its evidence
      // have been read; do not rely on timing or mock the filesystem reads.
      if (args[1] === manifest) {
        await writeFile(join(root, `${archive}.new`), "second manufacturing package");
        await rename(join(root, `${archive}.new`), join(root, archive));
        exported = true;
      }
      return result;
    };
    const revision = await inspectFabQuoteRevision(root, "fixture", archive, inspect);
    expect(exported).toBe(true);
    expect(revision).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
