import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db";
import { parsePublicGitHubUrl } from "../src/github-import";
import { ProjectStore } from "../src/projects";
import { boardAdoptionConflict, hydrateClonedBoard, listKicadPcbFiles } from "../src/opensource/remix";

test("public GitHub URL accepts only owner/repository HTTPS paths", () => {
  expect(parsePublicGitHubUrl("https://github.com/TensorFleet/fabdesk")).toEqual({ url: "https://github.com/TensorFleet/fabdesk.git", owner: "TensorFleet", repo: "fabdesk" });
  expect(parsePublicGitHubUrl("https://github.com/TensorFleet/fabdesk.git").repo).toBe("fabdesk");
  for (const bad of ["http://github.com/o/r", "https://evil.example/o/r", "https://user:token@github.com/o/r", "https://github.com/o/r/issues", "https://github.com/o/r?token=x", "https://github.com/o/%2Fetc", "https://github.com/o/../r"]) {
    expect(() => parsePublicGitHubUrl(bad)).toThrow();
  }
});

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

test("failed and canceled clones leave no registered or partial project; collisions are preserved", async () => {
  const root = await mkdtemp(join(tmpdir(), "fabdesk-gh-test-")); roots.push(root);
  const store = Store.open(join(root, "db.sqlite"));
  const projects = new ProjectStore(store.projects, join(root, "projects"), () => {}, { watch: false });
  await projects.init();
  try {
    await expect(projects.importFromGit({ name: "bad", gitUrl: "https://github.com/o/bad.git", failOnCollision: true, clone: async (_url, dest) => { await Bun.write(join(dest, "partial.txt"), "partial"); throw new Error("offline"); } })).rejects.toThrow("offline");
    expect(projects.summaries()).toHaveLength(0);
    expect(await readdir(join(root, "projects"))).toEqual([]);
    const controller = new AbortController();
    await expect(projects.importFromGit({ name: "canceled", gitUrl: "https://github.com/o/canceled.git", signal: controller.signal, clone: async () => { controller.abort(); } })).rejects.toThrow("canceled");
    expect(projects.summaries()).toHaveLength(0);
    const made = await projects.importFromGit({ name: "good", gitUrl: "https://github.com/o/good.git", failOnCollision: true, clone: async (_url, dest) => { await Bun.write(join(dest, "README.md"), "hello"); } });
    expect(made.path).toBe(join(root, "projects", "good"));
    await expect(projects.importFromGit({ name: "good", gitUrl: "https://github.com/o/good.git", failOnCollision: true, clone: async () => { throw new Error("must not clone"); } })).rejects.toThrow("already exists");
    expect(projects.summaries()).toHaveLength(1);
    const missing = Object.assign(new Error('Executable not found in $PATH: "git"'), {
      code: "ENOENT",
      syscall: "spawn git",
      path: "git",
    });
    try {
      await projects.importFromGit({
        name: "no-git",
        gitUrl: "https://github.com/greatscottgadgets/hackrf.git",
        failOnCollision: true,
        clone: async () => { throw missing; },
      });
      throw new Error("expected importFromGit to fail when git is missing");
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      expect(text).toMatch(/Git is not installed or is not on your PATH/);
      expect(text).not.toMatch(/could not clone/);
      expect(text).not.toMatch(/Executable not found/);
    }
    const otherEnoent = Object.assign(new Error("ENOENT: no such file or directory, open '/tmp/gone/helper'"), {
      code: "ENOENT",
      syscall: "open",
      path: "/tmp/gone/helper",
    });
    try {
      await projects.importFromGit({
        name: "other-enoent",
        gitUrl: "https://github.com/o/other.git",
        failOnCollision: true,
        clone: async () => { throw otherEnoent; },
      });
      throw new Error("expected importFromGit to keep the original error when ENOENT is not git");
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      expect(text).toMatch(/could not clone/);
      expect(text).toMatch(/ENOENT/);
      expect(text).not.toMatch(/Git is not installed/);
    }
    expect(projects.summaries()).toHaveLength(1);
  } finally { projects.close(); store.close(); }
});

test("board discovery covers zero, one, and multiple KiCad boards", async () => {
  const root = await mkdtemp(join(tmpdir(), "fabdesk-gh-boards-")); roots.push(root);
  expect(await listKicadPcbFiles(root)).toEqual([]);
  await Bun.write(join(root, "a.kicad_pcb"), "board");
  expect((await listKicadPcbFiles(root)).map((entry) => entry.path)).toEqual(["a.kicad_pcb"]);
  await Bun.write(join(root, "b.kicad_pcb"), "board");
  expect((await listKicadPcbFiles(root)).map((entry) => entry.path).sort()).toEqual(["a.kicad_pcb", "b.kicad_pcb"]);
});

test("same-name imports in different parents preserve destinations and survive restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "fabdesk-gh-names-")); roots.push(root);
  const store = Store.open(join(root, "db.sqlite"));
  const projectsRoot = join(root, "projects");
  let projects = new ProjectStore(store.projects, projectsRoot, () => {}, { watch: false });
  try {
    await projects.init();
    const original = await projects.create("same-repo");
    const parents = [join(root, "first"), join(root, "second")];
    for (const parent of parents) await mkdir(parent);
    const destinations = await Promise.all(parents.map((parent) => projects.importDestination("same-repo", parent)));
    expect(destinations.every((destination) => !destination.exists)).toBe(true);

    // Concurrent clones finish independently; registration must allocate its
    // unique internal slug without changing either confirmed folder path.
    const outcomes = await Promise.allSettled(parents.map((parentDirectory, index) => projects.importFromGit({
      name: "same-repo", parentDirectory, failOnCollision: true,
      gitUrl: `https://github.com/owner${index}/same-repo.git`,
      clone: async (_url, dir) => { await Bun.write(join(dir, "README.md"), `repository ${index}`); },
    })));
    const imported = outcomes.map((outcome) => {
      if (outcome.status === "rejected") throw outcome.reason;
      return outcome.value;
    });
    expect(imported.map((project) => project.path)).toEqual(destinations.map((destination) => destination.path));
    expect(new Set(store.projects.list().map((project) => project.slug)).size).toBe(3);
    expect(new Set([original.id, ...imported.map((project) => project.id)]).size).toBe(3);
    for (const [index, project] of imported.entries()) {
      expect(project.name).toBe("same-repo");
      expect(project.path).toBe(join(await realpath(parents[index]!), "same-repo"));
      expect(await readFile(join(project.path, "README.md"), "utf8")).toBe(`repository ${index}`);
    }
    projects.close();
    projects = new ProjectStore(store.projects, projectsRoot, () => {}, { watch: false });
    await projects.init();
    expect(projects.summaries()).toHaveLength(3);
    for (const project of [original, ...imported]) {
      expect((await projects.detail(project.id))?.path).toBe(project.path);
    }
  } finally { projects.close(); store.close(); }
});

test.skipIf(process.platform === "win32")("cancellation waits for git to exit before removing its destination", async () => {
  const root = await mkdtemp(join(tmpdir(), "fabdesk-gh-cancel-")); roots.push(root);
  const bin = join(root, "bin");
  await mkdir(bin);
  const git = join(bin, "git");
  // A clone may still write after receiving SIGTERM. Reproduce that window without a network.
  await Bun.write(git, `#!/bin/sh
for dest do :; done
trap 'mkdir -p "$dest"; printf late > "$dest/late"; exit 143' TERM
printf started > "$dest/started"
while :; do sleep 0.05; done
`);
  await chmod(git, 0o755);
  const previousPath = process.env["PATH"];
  process.env["PATH"] = `${bin}:${previousPath ?? ""}`;
  const store = Store.open(join(root, "db.sqlite"));
  const projects = new ProjectStore(store.projects, join(root, "projects"), () => {}, { watch: false });
  const controller = new AbortController();
  let importing: Promise<unknown> | undefined;
  try {
    await projects.init();
    importing = projects.importFromGit({ name: "canceled", gitUrl: "https://github.com/o/r.git", signal: controller.signal });
    const outcome = importing.then(() => null, (error: unknown) => error);
    const started = join(root, "projects", "canceled", "started");
    const deadline = Date.now() + 3000;
    while (!(await stat(started).catch(() => null)) && Date.now() < deadline) await Bun.sleep(10);
    expect(await stat(started).catch(() => null)).not.toBeNull();
    controller.abort();
    expect(await outcome).toMatchObject({ message: "GitHub import canceled" });
    await Bun.sleep(150);
    expect(projects.summaries()).toHaveLength(0);
    expect(await readdir(join(root, "projects"))).toEqual([]);
  } finally {
    controller.abort();
    await importing?.catch(() => {});
    if (previousPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = previousPath;
    projects.close(); store.close();
  }
});

test("a folder import opens the folder where it is and never overwrites the person's own board", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "fabdesk-folder-test-"))); roots.push(root);
  const store = Store.open(join(root, "db.sqlite"));
  const projects = new ProjectStore(store.projects, join(root, "projects"), () => {}, { watch: false });
  await projects.init();
  try {
    const source = join(root, "My Board");
    await mkdir(join(source, "hw"), { recursive: true });
    await Bun.write(join(source, "hw", "main.kicad_pcb"), "(kicad_pcb main)");
    await Bun.write(join(source, "board.kicad_pcb"), "(kicad_pcb own)");
    const made = await projects.importFromFolder({ name: "My Board", source });
    expect(made.path).toBe(source);
    expect(made.manifest.linkedFolder).toBe(true);
    expect(await readdir(join(root, "projects"))).toEqual([]);
    expect(await readFile(join(source, "hw", "main.kicad_pcb"), "utf8")).toBe("(kicad_pcb main)");

    // Opening the nested board would replace the top-level one, so it is refused and nothing changes.
    const handle = (await projects.handle(made.id))!;
    expect(await boardAdoptionConflict(handle, "hw/main.kicad_pcb")).toBe("board.kicad_pcb");
    expect(await boardAdoptionConflict(handle, "board.kicad_pcb")).toBeNull();
    const never = async () => { throw new Error("must not run"); };
    expect(await hydrateClonedBoard({ project: handle, files: [{ path: "hw/main.kicad_pcb" }], resolveCli: async () => null, exportPcbSvg: never, boardStats: never })).toBeNull();
    expect(await readFile(join(source, "board.kicad_pcb"), "utf8")).toBe("(kicad_pcb own)");

    await expect(projects.importFromFolder({ name: "Again", source })).rejects.toThrow("already the project");
    await expect(projects.importFromFolder({ name: "Inner", source: join(source, "hw") })).rejects.toThrow("inside the project");
    await expect(projects.importFromFolder({ name: "Outer", source: root })).rejects.toThrow("holds your fabPlane projects");
    await expect(projects.importFromFolder({ name: "gone", source: join(root, "missing") })).rejects.toThrow("exists on this computer");
    await expect(projects.importFromFolder({ name: "relative", source: "My Board" })).rejects.toThrow("absolute");

    // A manifest fabPlane cannot read is left exactly as it is.
    for (const file of ["fabdesk.json", "fabdesk.json.forgotten"]) {
      const odd = join(root, `odd-${file}`);
      await mkdir(odd);
      await Bun.write(join(odd, file), '{"schema":99,"keep":"me"}');
      await expect(projects.importFromFolder({ name: "Odd", source: odd })).rejects.toThrow("cannot read");
      expect(await readdir(odd)).toEqual([file]);
      expect(await readFile(join(odd, file), "utf8")).toBe('{"schema":99,"keep":"me"}');
    }

    // Two imports of one folder at once: one wins, the other is refused, and the manifest matches the row.
    const twice = join(root, "twice");
    await mkdir(twice);
    const settled = await Promise.allSettled([projects.importFromFolder({ name: "Twice", source: twice }), projects.importFromFolder({ name: "Twice", source: twice })]);
    const won = settled.filter(result => result.status === "fulfilled");
    expect(won).toHaveLength(1);
    expect(JSON.parse(await readFile(join(twice, "fabdesk.json"), "utf8")).id).toBe((won[0] as PromiseFulfilledResult<{ id: string }>).value.id);
    await projects.delete((won[0] as PromiseFulfilledResult<{ id: string }>).value.id);

    // Removing it from the list keeps every file; importing again brings the same project back.
    await projects.delete(made.id);
    expect(await readFile(join(source, "board.kicad_pcb"), "utf8")).toBe("(kicad_pcb own)");
    const back = await projects.importFromFolder({ name: "My Board", source });
    expect(back.id).toBe(made.id);
    expect(projects.summaries()).toHaveLength(1);
  } finally { projects.close(); store.close(); }
});
