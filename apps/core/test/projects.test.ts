import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db";
import { FORGOTTEN_MANIFEST, ProjectStore } from "../src/projects";

test("a SQLite I/O failure updating recency does not stop project file notifications", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fabdesk-watch-io-"));
  const store = Store.open(join(dir, "db.sqlite"));
  const events: Array<{ topic: string; paths?: string[] }> = [];
  const projects = new ProjectStore(
    store.projects,
    join(dir, "projects"),
    (event) => events.push(event as { topic: string; paths?: string[] }),
    { watch: false, debounceMs: 10 },
  );
  const originalTouch = store.projects.touch.bind(store.projects);
  const touch = spyOn(store.projects, "touch");
  try {
    await projects.init();
    const project = await projects.create("Watch I/O");
    touch.mockImplementation(() => {
      throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_WRITE" });
    });
    const expectChange = async (file: string) => {
      // Exercise the real debounce callback without relying on platform fs.watch timing.
      projects["queueChange"](project.id, file);
      const sawChange = () =>
        events.some((e) => e.topic === "project.changed" && e.paths?.includes(file));
      for (let i = 0; i < 100 && !sawChange(); i++) await Bun.sleep(20);
      expect(sawChange()).toBe(true);
    };
    const before = store.projects.get(project.id)?.updatedAt;
    await expectChange("first.txt");
    expect(touch).toHaveBeenCalledWith(project.id);
    expect(store.projects.get(project.id)?.updatedAt).toBe(before);

    touch.mockClear();
    touch.mockImplementation(originalTouch);
    await expectChange("second.txt");
    expect(touch).toHaveBeenCalledWith(project.id);
    expect(store.projects.get(project.id)?.updatedAt).not.toBe(before);
  } finally {
    projects.close();
    touch.mockRestore();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

describe("ProjectStore.delete", () => {
  let dir = "";
  let store: Store;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "fabdesk-projects-"));
    store = Store.open(join(dir, "db.sqlite"));
  });
  afterAll(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  test("a project deleted without purge keeps its files and stays gone after a restart", async () => {
    const root = join(dir, "projects");
    const events: Array<{ topic: string; projectId?: string }> = [];
    const projects = new ProjectStore(
      store.projects,
      root,
      (e) => events.push(e as { topic: string; projectId?: string }),
      { watch: false },
    );
    await projects.init();
    const p = await projects.create("Smoke Test");
    expect(await projects.delete(p.id)).toBe(true);
    // Announced, so the other device's project list refetches.
    expect(events.at(-1)).toMatchObject({ topic: "project.changed", projectId: p.id });
    expect(await stat(join(p.path, FORGOTTEN_MANIFEST)).then(() => true)).toBe(true);
    expect(await stat(join(p.path, "fabdesk.json")).catch(() => null)).toBeNull();
    projects.close();

    const again = new ProjectStore(store.projects, root, () => {}, { watch: false });
    await again.init();
    expect((await again.list()).map((h) => h.id)).not.toContain(p.id);
    again.close();
  });

  test("new projects leave board.layers unset instead of forcing 2 layers", async () => {
    const projects = new ProjectStore(store.projects, join(dir, "projects-unset-layers"), () => {}, {
      watch: false,
    });
    try {
      await projects.init();
      const created = await projects.create("Fresh Board");
      expect(created.manifest.board.layers).toBeUndefined();
      const saved = await Bun.file(join(created.path, "fabdesk.json")).json();
      expect(saved.board).toEqual({});
    } finally {
      projects.close();
    }
  });

  test("purge removes the directory", async () => {
    const projects = new ProjectStore(store.projects, join(dir, "projects2"), () => {}, {
      watch: false,
    });
    await projects.init();
    const p = await projects.create("Gone");
    await projects.delete(p.id, { purge: true });
    expect(await stat(p.path).catch(() => null)).toBeNull();
    projects.close();
  });
});

describe("ProjectStore absolute-path resolution", () => {
  test("absolute copies are ephemeral and cannot repoint a canonical project", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fabdesk-ephemeral-projects-"));
    const store = Store.open(join(dir, "db.sqlite"));
    const projectsRoot = join(dir, "projects");
    const projects = new ProjectStore(store.projects, projectsRoot, () => {}, { debounceMs: 5 });
    try {
      await projects.init();
      const canonical = await projects.create("Canonical Project");
      for (const path of ["board.kicad_pro", "board.kicad_sch", "board.kicad_pcb"])
        await writeFile(join(canonical.path, path), `canonical-${path}`);
      await Bun.sleep(20);
      const canonicalHandle = await projects.handle(canonical.id);
      expect(canonicalHandle?.dir).toBe(canonical.path);

      const createCopy = async (name: string, id: string) => {
        const copy = join(dir, "external", name);
        await mkdir(copy, { recursive: true });
        const now = new Date().toISOString();
        await writeFile(
          join(copy, "fabdesk.json"),
          JSON.stringify({
            schema: 1,
            id,
            name,
            createdAt: now,
            updatedAt: now,
            board: { layers: 2 },
            router: "fab_router",
          }),
        );
        for (const path of ["board.kicad_pro", "board.kicad_sch", "board.kicad_pcb"])
          await writeFile(join(copy, path), `${name}-${path}`);
        // Project handles canonicalize macOS /var and /private/var aliases.
        return await realpath(copy);
      };

      const rowsBefore = store.projects.list();
      const watchersBefore = (projects as any).watchers.size;
      const handlesBefore = (projects as any).handles.size;
      const unique = await createCopy("Unique Copy", "prj_ephemeral_unique");
      const uniqueHandle = await projects.resolve(unique);
      expect(uniqueHandle).toMatchObject({ id: "prj_ephemeral_unique", dir: unique });
      expect(store.projects.list()).toEqual(rowsBefore);
      expect((projects as any).watchers.size).toBe(watchersBefore);
      expect((projects as any).handles.size).toBe(handlesBefore);
      expect(await projects.resolve("prj_ephemeral_unique")).toBeNull();

      const duplicate = await createCopy("Duplicate Copy", canonical.id);
      const duplicateHandle = await projects.resolve(duplicate);
      expect(duplicateHandle).toMatchObject({
        id: canonical.id,
        name: "Duplicate Copy",
        dir: duplicate,
      });
      expect(store.projects.list()).toEqual(rowsBefore);
      expect((projects as any).watchers.size).toBe(watchersBefore);
      expect((projects as any).handles.size).toBe(handlesBefore);
      expect(await projects.resolve(canonical.id)).toBe(canonicalHandle);
      expect((await projects.resolve("Canonical Project"))?.dir).toBe(canonical.path);

      const invalid = join(dir, "external", "invalid");
      await mkdir(invalid, { recursive: true });
      await writeFile(join(invalid, "fabdesk.json"), "not-json");
      expect(await projects.resolve(invalid)).toBeNull();
      const missingNative = await createCopy("Missing Native", "prj_missing_native");
      await unlink(join(missingNative, "board.kicad_pcb"));
      expect(await projects.resolve(missingNative)).toBeNull();
      const escaped = await createCopy("Escaped Native", "prj_escaped_native");
      const outside = join(dir, "outside.kicad_sch");
      await writeFile(outside, "outside");
      await unlink(join(escaped, "board.kicad_sch"));
      // Junctions exercise the same realpath jail on Windows without requiring
      // Developer Mode or administrator privileges for file symlinks.
      await symlink(process.platform === "win32" ? dir : outside,
        join(escaped, "board.kicad_sch"), process.platform === "win32" ? "junction" : "file");
      expect(await projects.resolve(escaped)).toBeNull();
      expect(await projects.resolve(join(dir, "does-not-exist"))).toBeNull();
      expect(store.projects.list()).toEqual(rowsBefore);
      expect((projects as any).watchers.size).toBe(watchersBefore);

      projects.close();
      const restarted = new ProjectStore(store.projects, projectsRoot, () => {}, { watch: false });
      await restarted.init();
      expect((await restarted.resolve(canonical.id))?.dir).toBe(canonical.path);
      expect(await restarted.resolve("prj_ephemeral_unique")).toBeNull();
      restarted.close();
    } finally {
      projects.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("ProjectStore custom locations", () => {
  test("MCP discovery follows draft promotion and respects client edits and removal on restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-mcp-draft-"));
    const store = Store.open(":memory:");
    const open = () => new ProjectStore(store.projects, root, () => {}, {
      watch: false, mcpCommand: ["core with spaces", "mcp"],
    });
    const projects = open();
    const restarted = open();
    try {
      const draft = await projects.create("Idea", undefined, true);
      expect(await Bun.file(join(draft.path, ".mcp.json")).exists()).toBe(false);
      const project = await projects.promoteDraft(draft.id, "Final design");
      const claude = join(project.path, ".mcp.json");
      const codex = join(project.path, ".codex/config.toml");
      expect((await Bun.file(claude).json()).mcpServers.fabplane.args).toEqual(["mcp", "--project", project.path]);
      expect(await Bun.file(join(project.path, ".gitignore")).text()).toContain("/.mcp.json\n/.codex/config.toml");
      await unlink(claude);
      await writeFile(codex, "# custom");
      await restarted.init();
      expect((await restarted.resolve(project.path))?.id).toBe(project.id);
      expect(await Bun.file(claude).exists()).toBe(false);
      expect(await Bun.file(codex).text()).toBe("# custom");
    } finally {
      projects.close();
      restarted.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("creates outside the default root, avoids existing folders, and survives restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fabdesk-location-"));
    const store = Store.open(join(dir, "db.sqlite"));
    const root = join(dir, "default");
    const parent = join(dir, "chosen");
    const projects = new ProjectStore(store.projects, root, () => {}, { watch: false });
    const restarted = new ProjectStore(store.projects, root, () => {}, { watch: false });
    try {
      await mkdir(join(parent, "my-board"), { recursive: true });
      await writeFile(join(parent, "my-board", "keep.txt"), "existing data");
      const project = await projects.create("My Board", parent);
      expect(project.path).toBe(join(await realpath(parent), "my-board-2"));
      expect(await Bun.file(join(parent, "my-board", "keep.txt")).text()).toBe("existing data");
      expect(await Bun.file(join(project.path, "fabdesk.json")).exists()).toBe(true);
      await restarted.init();
      expect((await restarted.detail(project.id))?.path).toBe(project.path);
      const ordinary = await projects.create("Default Board");
      expect(ordinary.path).toBe(join(root, "default-board"));
      const concurrent = await Promise.all([projects.create("Parallel", parent), projects.create("Parallel", parent)]);
      expect(new Set(concurrent.map((p) => p.path)).size).toBe(2);
      const otherParent = join(dir, "other");
      await mkdir(otherParent);
      const acrossParents = await Promise.all([projects.create("Across", parent), projects.create("Across", otherParent)]);
      expect(new Set(acrossParents.map((p) => p.id)).size).toBe(2);
      await expect(projects.create("Relative", "relative/path")).rejects.toThrow("absolute");
      await expect(projects.create("File", join(parent, "my-board", "keep.txt"))).rejects.toThrow("folder");
    } finally {
      projects.close();
      restarted.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("ProjectStore.init slug and path reconciliation", () => {
  test("folder moves and swaps preserve thread links and saved quotes across restarts", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-move-"));
    const store = Store.open(":memory:");
    const projects = new ProjectStore(store.projects, root, () => {}, { watch: false });
    try {
      await projects.init();
      const a = await projects.create("Alpha");
      const b = await projects.create("Beta");
      const thread = store.threads.create({ projectId: a.id, agentId: "codex" });
      store.db.run("INSERT INTO fab_quotes VALUES (?, ?, ?, ?)", ["q", a.id, a.createdAt, "{}"]);
      const moved = join(root, "moved");
      await rename(a.path, moved);
      await projects.init();
      expect(store.projects.get(a.id)).toMatchObject({ path: moved, slug: "moved" });
      await rename(moved, a.path);
      await rename(b.path, moved);
      await rename(a.path, b.path);
      await projects.init();
      expect(store.projects.get(a.id)).toMatchObject({ path: b.path, slug: "beta" });
      expect(store.projects.get(b.id)).toMatchObject({ path: moved, slug: "moved" });
      expect(store.threads.get(thread.id)?.projectId).toBe(a.id);
      expect(store.db.query("SELECT project_id FROM fab_quotes WHERE id = 'q'").get()).toEqual({ project_id: a.id });
    } finally {
      projects.close();
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reconciles colliding slugs with external projects, missing rows, and replaced manifests without crashing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fabdesk-init-reconcile-"));
    const store = Store.open(join(dir, "db.sqlite"));
    const root = join(dir, "projects");
    const external = join(dir, "external", "shared-board");
    const now = new Date().toISOString();
    const writeManifest = async (targetDir: string, id: string, name: string) => {
      await mkdir(targetDir, { recursive: true });
      await writeFile(
        join(targetDir, "fabdesk.json"),
        JSON.stringify({
          schema: 1,
          id,
          name,
          createdAt: now,
          updatedAt: now,
          board: { layers: 2 },
        }),
      );
    };

    const initial = new ProjectStore(store.projects, root, () => {}, { watch: false });
    const restarted = new ProjectStore(store.projects, root, () => {}, { watch: false });
    const restartedAgain = new ProjectStore(store.projects, root, () => {}, { watch: false });
    try {
      await initial.init();
      // 1. An imported external folder owns slug "shared-board".
      await mkdir(external, { recursive: true });
      const imported = await initial.importFromFolder({ name: "Shared Board", source: external });
      expect(store.projects.get(imported.id)?.slug).toBe("shared-board");

      // A project inside the default root also lives in a folder named "shared-board".
      await writeManifest(join(root, "shared-board"), "prj_root_shared", "Shared Board Local");

      // 2. A stale DB row points to a deleted external directory with slug "revived-board",
      //    while a fresh folder with that same name exists in the default root.
      store.projects.upsert({
        id: "prj_stale_deleted",
        name: "Old Revived",
        slug: "revived-board",
        path: join(dir, "deleted-external", "revived-board"),
        createdAt: now,
        updatedAt: now,
      });
      await writeManifest(join(root, "revived-board"), "prj_revived_new", "Revived Board");

      // 3. A folder in the default root was replaced in-place with a new manifest id.
      const originalReplaced = await initial.create("Replaced Board");
      await writeManifest(originalReplaced.path, "prj_replaced_new", "Replaced Board v2");

      initial.close();

      await restarted.init();
      expect(store.projects.get(imported.id)?.slug).toBe("shared-board");
      expect(store.projects.get("prj_root_shared")).toMatchObject({
        id: "prj_root_shared",
        slug: "shared-board-prj_root_shared",
        path: join(root, "shared-board"),
      });
      expect(store.projects.get("prj_stale_deleted")).toBeNull();
      expect(store.projects.get("prj_revived_new")).toMatchObject({
        id: "prj_revived_new",
        slug: "revived-board",
        path: join(root, "revived-board"),
      });
      expect(store.projects.get(originalReplaced.id)).toBeNull();
      expect(store.projects.get("prj_replaced_new")).toMatchObject({
        id: "prj_replaced_new",
        slug: "replaced-board",
        path: originalReplaced.path,
      });

      // Restarting a second time preserves the disambiguated slug idempotently.
      restarted.close();
      await restartedAgain.init();
      expect(store.projects.get("prj_root_shared")?.slug).toBe("shared-board-prj_root_shared");
      expect(store.projects.get(imported.id)?.slug).toBe("shared-board");

      // 4. Copying a project folder into root with the same manifest id must not hijack the canonical path.
      await writeManifest(join(root, "copied-external"), imported.id, "Hijack Attempt");
      restartedAgain.close();
      const afterCopy = new ProjectStore(store.projects, root, () => {}, { watch: false });
      try {
        await afterCopy.init();
        expect(store.projects.get(imported.id)?.path).toBe(imported.path);
      } finally {
        afterCopy.close();
      }
    } finally {
      initial.close();
      restarted.close();
      restartedAgain.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
