import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { DatasheetLink, Datasheets, ProjectManifest } from "@fabdesk/protocol";
import { jailPath, visiblePublishedFile, withProjectWriterLock, writeAtomic, type ProjectHandle } from "@fabdesk/tools";
import type { Hono } from "hono";
import { z } from "zod/v4";
import type { AppDeps, Env } from "./app";

const sidecar = ".fabdesk/datasheets.json";
const route = "/projects/:id/datasheets";
const attach = z.strictObject({ projectId: z.string(), expectedRevision: z.string(), link: DatasheetLink });

// Reject even in-tree aliases. Only a genuinely absent sidecar means an empty list.
async function checkedPath(root: string, path: string) {
  let current = root;
  for (const part of path.split("/")) {
    current = join(current, part);
    const st = await lstat(current).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (st?.isSymbolicLink()) throw new Error("Invalid project path");
    if (!st) return null;
  }
  return jailPath(root, path);
}

async function readLocal(root: string, path: string, limit: number) {
  const absolute = await checkedPath(root, path);
  if (!absolute) return null;
  const file = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    if (!st.isFile() || st.size > limit || !(await checkedPath(root, path))) throw new Error("Unavailable");
    const current = await lstat(absolute);
    if (st.ino !== current.ino || st.dev !== current.dev) throw new Error("Changed file");
    return await file.readFile();
  } finally { await file.close(); }
}

async function load(h: ProjectHandle) {
  if ((await lstat(h.dir)).isSymbolicLink()) throw new Error("Invalid project root");
  const manifest = await readLocal(h.dir, "fabdesk.json", 4_000_000);
  const owner = manifest && ProjectManifest.parse(JSON.parse(manifest.toString()));
  if (!owner || owner.id !== h.id || owner.ideaDraft) throw new Error("Wrong project");
  const bytes = await readLocal(h.dir, sidecar, 4_000_000);
  const data = Datasheets.parse(bytes ? JSON.parse(bytes.toString()) : { version: 1, projectId: h.id, links: [] });
  if (data.projectId !== h.id) throw new Error("Wrong project");
  return { ...data, revision: createHash("sha256").update(bytes ?? h.id).digest("hex") };
}

function sameLink(a: DatasheetLink, b: DatasheetLink) {
  return a.ref === b.ref && a.path === b.path && a.page === b.page;
}

async function documentBytes(h: ProjectHandle, link: DatasheetLink) {
  const bytes = await readLocal(h.dir, link.path, 64 * 1024 * 1024);
  if (!bytes || bytes.toString("latin1", 0, 5) !== "%PDF-" || await visiblePublishedFile(h.dir, link.path) !== undefined) return null;
  const { PDFDocument } = await import("pdf-lib");
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  return link.page <= pdf.getPageCount() ? bytes : null;
}

export function datasheetRoutes(app: Hono<Env>, deps: AppDeps) {
  app.use(route + "/*", async (c, next) => {
    const token = deps.tokens.lookup(c.get("token"));
    if (!token || token.kind === "run") return c.json({ error: "Forbidden" }, 403);
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.get(route, async c => {
    const h = await deps.projects.handle(c.req.param("id"));
    if (!h) return c.json({ error: "Project unavailable" }, 404);
    const data = await load(h).catch(() => null);
    if (!data) return c.json({ error: "Invalid datasheet metadata or project" }, 409);
    return c.json(data);
  });
  app.post(`${route}/open`, async c => {
    const h = await deps.projects.handle(c.req.param("id"));
    if (!h) return c.json({ error: "Project unavailable" }, 404);
    const data = await load(h).catch(() => null);
    if (!data) return c.json({ error: "Invalid datasheet metadata or project" }, 409);
    const input = DatasheetLink.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return c.json({ error: "Invalid link" }, 400);
    const link = data.links.find(l => sameLink(l, input.data));
    if (!link) return c.json({ error: "Stale link" }, 409);
    const bytes = await documentBytes(h, link).catch(() => null);
    if (!bytes) return c.json({ error: "PDF or page unavailable" }, 404);
    return new Response(bytes, { headers: { "Content-Type": "application/pdf", "Cache-Control": "no-store" } });
  });
  app.post(route, async c => {
    const id = c.req.param("id");
    const input = attach.safeParse(await c.req.json().catch(() => null));
    if (!input.success || input.data.projectId !== id) return c.json({ error: "Invalid datasheet link" }, 400);
    const h = await deps.projects.handle(id);
    if (!h || h.manifest().ideaDraft || h.externalKicad || h.reviewSource) return c.json({ error: "Project unavailable" }, 403);
    const { link, expectedRevision } = input.data;
    try {
      for (const name of ["writer.owner.json", "writer.sqlite", "writer.sqlite-journal", "writer.sqlite-wal", "writer.sqlite-shm"])
        await checkedPath(h.dir, ".fabdesk/locks/" + name);
      await load(h);
      return await withProjectWriterLock(h.dir, { projectId: id, operation: "datasheet.attach" }, async () => {
        const { revision, ...data } = await load(h);
        if (revision !== expectedRevision) return c.json({ error: "Stale revision" }, 409);
        if (!await documentBytes(h, link).catch(() => null)) return c.json({ error: "Invalid PDF or page" }, 400);
        if (!data.links.some(l => sameLink(l, link))) {
          data.links.push(link);
          const payload = JSON.stringify(Datasheets.parse(data), null, 2) + "\n";
          await writeAtomic(await jailPath(h.dir, sidecar), payload, async () => {
            if ((await load(h)).revision !== revision) throw new Error("Stale revision");
          });
          deps.store.projects.touch(id);
          deps.bus.emit({ topic: "project.changed", projectId: id, paths: [sidecar], ts: Date.now() });
        }
        return c.json(await load(h));
      });
    } catch { return c.json({ error: "Cannot update datasheet metadata" }, 409); }
  });
}
