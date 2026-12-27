import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureDesignRevisionFromDirectory } from "@fabdesk/board-diff";
import type { BenchReport } from "@fabdesk/protocol";
import { benchReport } from "../src/bench";
import { serve } from "../src/serve";

test("local manual checklist binds observed values to the selected saved revision", async () => {
  const home = await mkdtemp(join(tmpdir(), "bench-"));
  const previous = process.env.FABDESK_PROJECTS_DIR;
  process.env.FABDESK_PROJECTS_DIR = join(home, "projects");
  try {
    await writeFile(join(home, ".fabdesk-dev"), "");
    const daemon = await serve({
      dataDir: home,
      port: 0,
      localAuth: true,
      quiet: true,
      noHandshake: true,
      watchProjects: false,
    });
    try {
      const { id, path } = await daemon.projects.create("Bench");
      const file = join(path, "board.kicad_pcb");
      const pcb = '(kicad_pcb (version 20240108) (generator "fixture") (layers (0 "F.Cu" signal)))';
      await writeFile(file, pcb);
      const revision = (await captureDesignRevisionFromDirectory(path)).revisionId;
      const manifestPath = join(path, "fabdesk.json");
      const manifest = await readFile(manifestPath, "utf8");
      const before = await readdir(path);
      const url = daemon.url + "/projects/" + id + "/bench";
      const request = (body?: unknown, token = daemon.token) =>
        fetch(url, {
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        });
      const get = async (): Promise<BenchReport> => {
        const response = await request();
        expect(response.status).toBe(200);
        return (await response.json()) as BenchReport;
      };
      expect((await get()).revision).toBe(revision);
      const reading = { label: "Offset", min: -1, max: 0, unit: "V" };
      const add = { projectId: id, revision, version: null, action: "add", reading };
      const run = daemon.tokens.mintRunToken({ projectId: id, runId: "run", threadId: "thread" });
      const external = await mkdtemp(join(home, "external-"));
      await writeFile(join(external, "board.kicad_pcb"), pcb);
      const handle = (await daemon.projects.resolve(external))!;
      expect(handle.externalKicad).toBeDefined();
      expect((await benchReport(home, handle)).revision).toBeNull();
      await expect(
        benchReport(home, handle, { ...add, action: "add", projectId: handle.id }),
      ).rejects.toThrow();
      expect(await readdir(external)).toEqual(["board.kicad_pcb"]);
      expect((await request(add, run)).status).toBe(403);
      expect((await request(add, "bad")).status).toBe(401);
      expect((await request({ ...add, projectId: "other" })).status).toBe(412);
      for (const invalid of [
        { min: 1 },
        { max: null },
        { actual: "0" },
        { label: " " },
        { unit: "" },
        { status: "pass" },
      ])
        expect((await request({ ...add, reading: { ...reading, ...invalid } })).status).toBe(400);
      expect((await request(add)).status).toBe(200);
      expect((await request(add)).status).toBe(412);
      let report = await get();
      const entry = report.entries[0]!;
      expect(entry.status).toBe("unknown");
      const edit = () => ({ ...add, action: "edit", id: entry.id, version: report.version });
      for (const [actual, source, status] of [
        [0, " ", "unknown"],
        [undefined, "meter", "unknown"],
        [-1, "meter", "pass"],
        [0, "meter", "pass"],
        [0.1, "meter", "fail"],
        [-2, "meter", "fail"],
      ] as const) {
        expect((await request({ ...edit(), reading: { ...reading, actual, source } })).status).toBe(
          200,
        );
        report = await get();
        expect(report.entries[0]?.status).toBe(status);
      }
      expect(await readdir(path)).toEqual(before);
      expect(await readFile(file, "utf8")).toBe(pcb);
      expect((await captureDesignRevisionFromDirectory(path)).revisionId).toBe(revision);
      await writeFile(manifestPath, JSON.stringify({ ...JSON.parse(manifest), id: "replacement" }));
      expect((await get()).revision).toBeNull();
      expect((await request(edit())).status).toBe(412);
      await writeFile(manifestPath, manifest);
      // Saving identical bytes preserves the revision and the recorded result.
      await writeFile(file, pcb);
      expect(await get()).toEqual(report);
      await writeFile(file, pcb + "\n");
      const changed = await get();
      expect(changed.entries[0]).toMatchObject({ revision, status: "stale" });
      expect((await request(edit())).status).toBe(412);
      expect((await request({ ...edit(), revision: changed.revision })).status).toBe(412);
      await rm(file);
      await writeFile(join(path, "other.kicad_pcb"), pcb);
      expect(await get()).toMatchObject({ revision: null, entries: [{ status: "unknown" }] });
      expect((await request(edit())).status).toBe(412);
      await writeFile(file, pcb);
      expect((await get()).entries[0]?.status).toBe("fail");
      expect(
        (
          await request({
            action: "delete",
            projectId: id,
            revision,
            version: report.version,
            id: entry.id,
          })
        ).status,
      ).toBe(200);
      expect((await get()).entries).toEqual([]);
    } finally {
      await daemon.close();
    }
  } finally {
    if (previous === undefined) delete process.env.FABDESK_PROJECTS_DIR;
    else process.env.FABDESK_PROJECTS_DIR = previous;
    await rm(home, { recursive: true, force: true });
  }
});
