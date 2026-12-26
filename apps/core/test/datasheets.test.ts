import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import { CoreClient } from "../../../packages/client-core/src/CoreClient";
import { mockServices } from "../../../packages/tools/test/mock-services";
import { serve } from "./serve-fixture";

test("Files datasheets use authenticated, revision-bound project PDFs", async () => {
  const home = await mkdtemp(join(tmpdir(), "fabdesk-datasheets-"));
  const previous = process.env.FABDESK_PROJECTS_DIR;
  process.env.FABDESK_PROJECTS_DIR = join(home, "projects");
  try {
    await writeFile(join(home, ".fabdesk-dev"), "");
    const daemon = await serve({ dataDir: home, port: 0, localAuth: true, quiet: true,
      noHandshake: true, watchProjects: false, services: () => mockServices([]) });
    try {
      const client = new CoreClient({ baseUrl: daemon.url, token: daemon.token });
      const { id, path } = await daemon.projects.create("Datasheets");
      const other = await daemon.projects.create("Other");
      const endpoint = daemon.url + "/projects/" + id + "/datasheets";
      expect((await fetch(endpoint)).status).toBe(401);
      const run = new CoreClient({ baseUrl: daemon.url, token: daemon.tokens.mintRunToken({
        projectId: other.id, runId: "test", threadId: "test",
      }) });
      await expect(run.listDatasheets(id)).rejects.toMatchObject({ status: 403 });
      const link = { ref: "U12", path: "docs/IC sheet.PDF", page: 2 };
      await expect(run.openDatasheet(id, link)).rejects.toMatchObject({ status: 403 });
      const file = join(path, link.path);
      const sidecar = join(path, ".fabdesk/datasheets.json");
      const manifest = await readFile(join(path, "fabdesk.json"));
      const board = join(path, "board.kicad_pcb");
      await writeFile(board, "unchanged");
      const pdf = await PDFDocument.create();
      pdf.addPage(); pdf.addPage();
      const bytes = await pdf.save();
      await mkdir(join(path, "docs"));
      await writeFile(file, bytes);
      await writeFile(join(path, "fake.pdf"), "%PDF-1.5\nnot a document");
      await writeFile(join(home, "outside.pdf"), bytes);
      await symlink(home, join(path, "alias"), "dir");
      const empty = await client.listDatasheets(id);
      expect(empty.links).toEqual([]);
      const attach = (patch = {}) => client.attachDatasheet(id, { ...link, ...patch }, empty.revision);
      for (const bad of ["../outside.pdf", "docs/../fake.pdf", file, "C:/file.pdf", "docs\\x.pdf",
        "alias/outside.pdf", "missing.pdf", "fake.pdf", "board.kicad_pcb"]) {
        await expect(attach({ path: bad })).rejects.toMatchObject({ status: 400 });
      }
      for (const page of [0, -1, 1.5, 3, "2"]) await expect(attach({ page })).rejects.toMatchObject({ status: 400 });
      for (const ref of ["", "U?", "12", "U 1", "../U1"]) await expect(attach({ ref })).rejects.toMatchObject({ status: 400 });
      await expect(client.request("/projects/" + other.id + "/datasheets", { method: "POST",
        json: { projectId: id, link, expectedRevision: empty.revision } })).rejects.toMatchObject({ status: 400 });
      const saved = await attach();
      expect(saved.links).toEqual([link]);
      expect(await client.listDatasheets(id)).toEqual(saved);
      const raw = await readFile(sidecar, "utf8");
      expect(JSON.parse(raw)).toEqual({ version: 1, projectId: id, links: [link] });
      await expect(attach({ page: 1 })).rejects.toMatchObject({ status: 409 });
      const open = () => client.openDatasheet(id, link);
      await expect(client.openDatasheet(other.id, link)).rejects.toMatchObject({ status: 409 });
      await expect(client.openDatasheet(id, { ...link, page: 1 })).rejects.toMatchObject({ status: 409 });
      expect(new Uint8Array(await (await open()).arrayBuffer())).toEqual(bytes);
      await rename(file, file + ".bak");
      expect((await client.listDatasheets(id)).links).toEqual([link]);
      await expect(open()).rejects.toMatchObject({ status: 404 });
      await symlink(join(home, "outside.pdf"), file);
      await expect(open()).rejects.toMatchObject({ status: 404 });
      for (const invalid of ["{", raw.replace(id, other.id), raw.replace(link.path, "../outside.pdf"), raw.replace('"version": 1', '"version": 2')]) {
        await writeFile(sidecar, invalid);
        await expect(client.listDatasheets(id)).rejects.toMatchObject({ status: 409 });
        await expect(open()).rejects.toMatchObject({ status: 409 });
        await expect(attach()).rejects.toMatchObject({ status: 409 });
        expect(await readFile(sidecar, "utf8")).toBe(invalid);
      }
      await rename(sidecar, join(home, "outside.json"));
      await symlink(join(home, "outside.json"), sidecar);
      await expect(client.listDatasheets(id)).rejects.toMatchObject({ status: 409 });
      expect(await readFile(board, "utf8")).toBe("unchanged");
      expect(await readFile(join(path, "fabdesk.json"))).toEqual(manifest);
    } finally { await daemon.close(); }
  } finally {
    if (previous === undefined) delete process.env.FABDESK_PROJECTS_DIR;
    else process.env.FABDESK_PROJECTS_DIR = previous;
    await rm(home, { recursive: true, force: true });
  }
}, 20000);
