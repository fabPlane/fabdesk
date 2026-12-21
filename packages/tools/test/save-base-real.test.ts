/** Opt-in native regression; always operates on copies of the supplied seed. */
import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { edit } from "@fabdesk/board-workflow";
import { adoptCandidate } from "../src/board-adopt";
import { createRegistry } from "../src";
import { contextFactory, mockServices, tempProject } from "./mock-services";

const cli = process.env.SAVE_NATIVE_CLI;
const seed = process.env.SAVE_BASE_SEED;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
for (const nested of [false, true]) (cli && seed ? test : test.skip)(`native repeated save advances only its own base${nested ? " at the mirrored root" : ""}`, async () => {
  const { adoptBoard } = await import("../../../apps/core/src/workflow-adopt");
  const { runDrc } = await import("../../kicad/src");
  const project = await tempProject("save-base-real");
  const root = await mkdtemp(join(tmpdir(), "save-base-native-"));
  try {
    await cp(seed!, project.dir, { recursive: true });
    const board = nested ? "hw/a/board.kicad_pcb" : "board.kicad_pcb";
    if (nested) {
      await mkdir(join(project.dir, "hw/a"), { recursive: true });
      for (const ext of ["kicad_pcb", "kicad_pro", "kicad_sch"])
        await cp(join(project.dir, `board.${ext}`), join(project.dir, `hw/a/board.${ext}`));
    }
    const base = { project: project.dir, files: await edit.designFileHashes(project.dir), keep: "metadata" };
    const originFile = join(root, "origin.json");
    const candidate = join(root, board);
    await mkdir(dirname(candidate), { recursive: true });
    const original = await readFile(join(project.dir, board), "utf8");
    const annotate = (text: string, label: string) => text.slice(0, text.lastIndexOf(")")) + `(gr_text "${label}" (at 0 0) (layer "Cmts.User") (uuid "${randomUUID()}") (effects (font (size 1 1) (thickness 0.15))))\n)`;
    await writeFile(candidate, annotate(original, "first save"));
    await writeFile(originFile, JSON.stringify(base));
    const services = mockServices([project]);
    services.kicad.resolveCli = async () => ({ path: resolve(cli!), version: "native-save-base" });
    services.kicad.runDrc = runDrc;
    services.boardAdopt = { adopt: adoptBoard };
    const ctx = await contextFactory(services, project)({ def: createRegistry().get("board_job")!, projectRef: undefined, signal: new AbortController().signal, progress: () => {} } as never);
    const save = (path = candidate) => adoptCandidate(ctx, { candidate: path, board, reason: "save base regression" });
    await save();
    const rebased = JSON.parse(await readFile(originFile, "utf8"));
    expect(rebased.files[board]).toBe(sha(await readFile(join(project.dir, board), "utf8")));
    const pro = board.replace(".kicad_pcb", ".kicad_pro");
    expect(rebased.files[pro]).toBe(sha(await readFile(join(project.dir, pro), "utf8")));
    expect(rebased.keep).toBe("metadata");
    const old = join(root, "old");
    await mkdir(dirname(join(old, board)), { recursive: true });
    await writeFile(join(old, board), original);
    await writeFile(join(old, "origin.json"), JSON.stringify(base));
    await expect(save(join(old, board))).rejects.toThrow("newer work");
    await writeFile(candidate, annotate(original, "second save"));
    const saved = await save();
    expect(saved.data.replacedNewer).toEqual([]);
    expect(saved.text).not.toContain("newer work");
    expect(await readFile(join(project.dir, board), "utf8")).toContain("second save");
    await writeFile(join(project.dir, board), annotate(original, "KiCad user edit"));
    await expect(save()).rejects.toThrow("newer work");
  } finally { await rm(root, { recursive: true, force: true }); await rm(project.dir, { recursive: true, force: true }); }
}, 180_000);
