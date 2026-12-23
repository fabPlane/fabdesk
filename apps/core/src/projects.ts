/**
 * Project store: `~/fabdesk/<slug>/` directories with `fabdesk.json` manifests, mirrored in SQLite
 * for listing/lookup. Emits `project.changed` from a debounced recursive fs.watch.
 */
import { projectMcpIgnores, writeProjectMcp } from "./project-mcp";
import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawn } from "node:child_process";
import {
  ASSEMBLY_MANIFEST_PATH,
  ProjectAssembly,
  ProjectManifest,
  type CoreEvent,
  type FileEntry,
  type ProjectDetail,
  type ProjectSummary,
} from "@fabdesk/protocol";
import {
  inspectOwnedProjectFile,
  PROJECT_FILES,
  resolveExternalWorkspaceDir,
  ToolError,
  jailPath,
  writeJson,
  type ProjectHandle,
  type ProjectResolver,
} from "@fabdesk/tools";
import type { ProjectRepo } from "./db";
import { newId } from "./db";
import { logger } from "./log";
import { OutputGenerationTimes } from "./output-generation-times";

export type GitWorktreeIdentity = {
  worktreeRoot: string;
  gitDir: string;
  commonDir: string;
  isLinkedWorktree: boolean;
};

/**
 * Inspect whether `dir` resides inside a git repository or linked git worktree.
 * Pure filesystem inspection (no git subprocess required).
 */
export async function inspectGitWorktree(dir: string): Promise<GitWorktreeIdentity | null> {
  let current = await realpath(resolve(dir)).catch(() => null);
  if (!current) return null;
  while (true) {
    const dotGit = join(current, ".git");
    const st = await stat(dotGit).catch(() => null);
    if (st?.isDirectory()) {
      const gitDir = await realpath(dotGit).catch(() => dotGit);
      return {
        worktreeRoot: current,
        gitDir,
        commonDir: gitDir,
        isLinkedWorktree: false,
      };
    }
    if (st?.isFile()) {
      const raw = await readFile(dotGit, "utf8").catch(() => "");
      const match = /^gitdir:\s*(.+)$/m.exec(raw);
      if (!match) return null;
      const gitDirRaw = resolve(current, match[1]!.trim());
      const gitDir = await realpath(gitDirRaw).catch(() => gitDirRaw);
      const commonRaw = await readFile(join(gitDir, "commondir"), "utf8").catch(() => "");
      const commonDir = commonRaw.trim()
        ? await realpath(resolve(gitDir, commonRaw.trim())).catch(() =>
            resolve(gitDir, commonRaw.trim()),
          )
        : gitDir;
      return {
        worktreeRoot: current,
        gitDir,
        commonDir,
        isLinkedWorktree: commonDir !== gitDir,
      };
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** A chosen parent directory that does not exist or is not a folder; HTTP answers 400 `invalid_parent_directory`. */
export class InvalidParentDirectory extends ToolError {
  constructor(message = "Project location does not exist") {
    super(message, "invalid_args");
  }
}

export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s || "project";
}

/** Where a forgotten (deleted without purge) project's manifest goes so the directory is not re-adopted. */
export const FORGOTTEN_MANIFEST = "fabdesk.json.forgotten";

export class ProjectStore implements ProjectResolver {
  private readonly outputGenerationTimes = new OutputGenerationTimes();
  private readonly handles = new Map<string, ProjectHandle>();
  private readonly draftIds = new Set<string>();
  private readonly promoting = new Set<string>();
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly pendingChanges = new Map<
    string,
    { paths: Set<string>; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(
    private readonly repo: ProjectRepo,
    private readonly rootDir: string,
    private readonly emit: (e: CoreEvent) => void,
    private readonly opts: { watch?: boolean; debounceMs?: number; workspaceRootDir?: string; mcpCommand?: [string, ...string[]] } = {},
  ) {}

  private workspaceRoot(): string {
    return this.opts.workspaceRootDir ?? join(dirname(resolve(this.rootDir)), "workspaces");
  }

  private uniqueSlug(preferred: string, id: string, existingSlug?: string): string {
    const taken = new Set(
      this.repo
        .list()
        .filter((project) => project.id !== id)
        .map((project) => project.slug),
    );
    if (!taken.has(preferred)) return preferred;
    if (existingSlug && !taken.has(existingSlug)) return existingSlug;
    const base = `${preferred}-${id}`;
    if (!taken.has(base)) return base;
    for (let i = 2; ; i++) {
      const candidate = `${base}-${i}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  /** Scan the projects directory and reconcile with the DB (manifests on disk win). */
  async init(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });
    // Discover moves before pruning stale registrations. Deleting and re-inserting the
    // same ID would cascade to saved quotes and unlink its conversation threads.
    const entries = await readdir(this.rootDir, { withFileTypes: true });
    const discovered = new Map<string, { dir: string; real: string; manifest: ProjectManifest }>();
    const byPath = new Map<string, string>();
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const dir = join(this.rootDir, e.name);
      const manifest = await this.readManifest(dir);
      if (!manifest) continue;
      const real = await realpath(dir);
      byPath.set(real, manifest.id);
      const previous = discovered.get(manifest.id);
      if (previous) {
        // A copy must never take over an existing canonical registration.
        const existing = this.repo.get(manifest.id);
        if (!existing || (await realpath(existing.path).catch(() => existing.path)) !== real) continue;
      }
      discovered.set(manifest.id, { dir, real, manifest });
    }

    const moved = new Set<string>();
    const stale: string[] = [];
    for (const p of this.repo.list()) {
      const real = await realpath(p.path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      const found = discovered.get(p.id);
      if (real && (!byPath.has(real) || byPath.get(real) === p.id)) {
        // Prefer the registered path (including external imports) over a duplicate.
        if (found && found.real !== real) discovered.delete(p.id);
      } else if (found) {
        moved.add(p.id);
      } else {
        stale.push(p.id);
      }
    }
    this.repo.reconcilePaths(moved, stale, () => {
      for (const { dir: rawDir, manifest } of discovered.values()) {
        const existingById = moved.has(manifest.id) ? null : this.repo.get(manifest.id);
        const slug = this.uniqueSlug(basename(rawDir), manifest.id, existingById?.slug);
        this.repo.upsert({
          id: manifest.id,
          name: manifest.name,
          slug,
          path: existingById?.path ?? rawDir,
          createdAt: manifest.createdAt,
          updatedAt: manifest.updatedAt,
        });
      }
    });
    for (const p of this.repo.list()) {
      if ((await this.readManifest(p.path))?.ideaDraft) this.draftIds.add(p.id);
      if (this.opts.watch !== false) this.watchDir(p.id, p.path);
    }
  }

  async list(): Promise<ProjectHandle[]> {
    const out: ProjectHandle[] = [];
    for (const p of this.repo.list()) {
      const h = await this.handle(p.id);
      if (h) out.push(h);
    }
    return out;
  }

  summaries(): ProjectSummary[] {
    return this.repo.list().map(({ slug: _slug, ...s }) => ({ ...s, ...(this.draftIds.has(s.id) ? { isDraft: true } : {}) }));
  }

  /**
   * Where a new project folder goes: the projects root, or a chosen absolute folder (real path).
   * A chosen folder that does not exist, or is not a folder, is `InvalidParentDirectory`.
   */
  private async parentRoot(parentDirectory: string | undefined): Promise<string> {
    if (!parentDirectory) return this.rootDir;
    if (!isAbsolute(parentDirectory)) throw new ToolError("Choose an absolute project location", "invalid_args");
    const root = await realpath(parentDirectory).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT" || e.code === "ENOTDIR" || e.code === "ELOOP" || e.code === "EACCES")
        throw new InvalidParentDirectory();
      throw e;
    });
    if (!(await stat(root)).isDirectory()) throw new InvalidParentDirectory("Project location must be a folder");
    return root;
  }

  async importDestination(name: string, parentDirectory?: string): Promise<{ path: string; exists: boolean }> {
    const root = await this.parentRoot(parentDirectory);
    const path = join(root, slugify(name));
    return { path, exists: !!(await stat(path).catch(() => null)) };
  }

  async resolve(ref: string, opts?: { boardName?: string }): Promise<ProjectHandle | null> {
    // Absolute selectors are deliberately ephemeral. In particular, a copied manifest must never
    // repoint the persistent row or ID-keyed handle belonging to the canonical project.
    if (isAbsolute(ref) && /\.kicad_(pcb|pro|sch)$/i.test(ref) && (await stat(ref).catch(()=>null))?.isFile())
      return this.ephemeralHandle(dirname(ref), {boardName:basename(ref,extname(ref))});
    if (isAbsolute(ref) || /^[A-Za-z]:[\\/]/.test(ref)) return this.ephemeralHandle(ref, opts);
    const row = this.repo.find(ref) ?? (ref.includes(sep) ? this.repo.find(resolve(ref)) : null);
    if (row) return this.handle(row.id);
    return null;
  }

  /**
   * Reject conflicting main/worktree targets on mutating calls unless explicitly selected.
   * Prevents a session bound to a main checkout from mutating a linked worktree (or vice versa),
   * and prevents an ambiguous ID/name selector from mutating the wrong worktree of the same repo.
   */
  async assertNoWorktreeConflict(
    project: ProjectHandle,
    opts: {
      explicitAbsoluteRef: boolean;
      boundProjectDir?: string | null;
      cwd?: string | null;
    },
  ): Promise<void> {
    const targetDir = await realpath(project.dir).catch(() => resolve(project.dir));
    const targetGit = await inspectGitWorktree(targetDir);

    // 1. Mid-session redirection guard: never silently redirect a write across main/worktree or copied project dirs.
    if (opts.boundProjectDir) {
      const boundDir = await realpath(opts.boundProjectDir).catch(() => resolve(opts.boundProjectDir!));
      if (boundDir !== targetDir) {
        const boundGit = await inspectGitWorktree(boundDir);
        const boundManifest = await this.readManifest(boundDir);
        const sameGitRepo = Boolean(targetGit && boundGit && targetGit.commonDir === boundGit.commonDir);
        const sameProjectId = Boolean(boundManifest && boundManifest.id === project.id);
        if (sameGitRepo || sameProjectId) {
          throw new ToolError(
            `Conflicting main/worktree target: this session is bound to ${boundDir}, refusing to write to ${targetDir}. Open a session targeting ${targetDir} explicitly.`,
            "precondition",
            {
              code: "project_worktree_conflict",
              projectId: project.id,
              boundDir,
              targetDir,
              ...(targetGit ? { gitCommonDir: targetGit.commonDir } : {}),
            },
          );
        }
      }
    }

    // 2. Non-explicit selector (by ID, slug, or implicit default) when cwd is in a sibling git worktree of the same repo.
    if (!opts.explicitAbsoluteRef && targetGit && opts.cwd) {
      const cwdDir = await realpath(opts.cwd).catch(() => null);
      if (cwdDir) {
        const cwdGit = await inspectGitWorktree(cwdDir);
        if (
          cwdGit &&
          cwdGit.commonDir === targetGit.commonDir &&
          cwdGit.worktreeRoot !== targetGit.worktreeRoot
        ) {
          throw new ToolError(
            `Ambiguous main/worktree target: resolved ${targetDir}, but current directory is in sibling worktree ${cwdGit.worktreeRoot}. Pass the explicit absolute project path to select which worktree to modify.`,
            "precondition",
            {
              code: "project_worktree_conflict",
              projectId: project.id,
              targetDir,
              cwdWorktreeRoot: cwdGit.worktreeRoot,
              gitCommonDir: targetGit.commonDir,
            },
          );
        }
      }
    }
  }

  /**
   * Discover ordinary (non-Fabdesk) KiCad boards in a directory without writing any files.
   * Groups `.kicad_pro`, `.kicad_pcb`, and `.kicad_sch` files by board stem.
   */
  async discoverKicadBoards(dir: string): Promise<
    Array<{ name: string; boardPro?: string; boardPcb?: string; boardSch?: string }>
  > {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const byStem = new Map<string, { name: string; boardPro?: string; boardPcb?: string; boardSch?: string }>();
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (lower.endsWith(".kicad_pro") || lower.endsWith(".kicad_pcb") || lower.endsWith(".kicad_sch")) {
        const stem = entry.name.slice(0, entry.name.length - extname(entry.name).length);
        const rec = byStem.get(stem) ?? { name: stem };
        if (lower.endsWith(".kicad_pro")) rec.boardPro = entry.name;
        else if (lower.endsWith(".kicad_pcb")) rec.boardPcb = entry.name;
        else if (lower.endsWith(".kicad_sch")) rec.boardSch = entry.name;
        byStem.set(stem, rec);
      }
    }
    const all = [...byStem.values()].sort((a, b) => a.name.localeCompare(b.name));
    // Sub-sheets without a matching .kicad_pro or .kicad_pcb are secondary when a primary board exists.
    const primary = all.filter((b) => b.boardPro || b.boardPcb);
    return primary.length > 0 ? primary : all;
  }

  private async ephemeralHandle(
    requestedDir: string,
    opts?: { boardName?: string },
  ): Promise<ProjectHandle | null> {
    const resolved = resolve(requestedDir);
    const metadata = await stat(resolved).catch(() => null);
    if (!metadata?.isDirectory()) return null;
    const dir = await realpath(resolved).catch(() => null);
    if (!dir) return null;

    // 1. Fabdesk project with manifest
    const manifest = await this.readManifest(dir);
    if (manifest) {
      const required = [
        PROJECT_FILES.manifest,
        PROJECT_FILES.boardPro,
        PROJECT_FILES.boardSch,
        PROJECT_FILES.boardPcb,
      ];
      let hasAllRequired = true;
      for (const path of required) {
        const jailed = await jailPath(dir, path).catch(() => null);
        const file = jailed ? await stat(jailed).catch(() => null) : null;
        if (!file?.isFile()) {
          hasAllRequired = false;
          break;
        }
      }
      if (hasAllRequired) {
        // Share Desktop's live handle only for the exact registered folder.
        // A copied manifest can carry the same ID in a different worktree.
        const registered = this.repo.get(manifest.id);
        if (registered && await realpath(registered.path).catch(() => null) === dir) {
          const live = await this.handle(registered.id);
          if (live?.dir === dir) return live;
        }
        let current = manifest;
        const h: ProjectHandle = {
          id: manifest.id,
          name: manifest.name,
          dir,
          manifest: () => current,
          async updateManifest(patch) {
            current = ProjectManifest.parse({
              ...current,
              ...patch,
              id: manifest.id,
              updatedAt: new Date().toISOString(),
            });
            await writeJson(await jailPath(dir, PROJECT_FILES.manifest), current);
            h.name = current.name;
            return current;
          },
        };
        return h;
      }
      // A newly created Desktop project can be empty until its first build.
      // Only its registered directory can use the managed handle before native files exist.
      const row = this.repo.get(manifest.id);
      if (
        row &&
        (await realpath(row.path).catch(() => null)) === dir &&
        (await jailPath(dir, PROJECT_FILES.manifest).catch(() => null)) &&
        !(await readdir(dir)).some(name => /^board\.kicad_(pro|sch|pcb)$/i.test(name))
      ) {
        return this.handle(row.id);
      }
    }

    if (manifest || await stat(join(dir,PROJECT_FILES.manifest)).catch(()=>null)) return null;

    // 2. Ordinary Git-tracked / plain KiCad folder (no fabdesk.json required, zero source writes)
    const boards = await this.discoverKicadBoards(dir);
    if (boards.length === 0) return null;

    const availableBoards = boards.map((b) => b.name);
    let chosen = boards[0]!;
    if (boards.length > 1 || opts?.boardName) {
      if (!opts?.boardName) {
        throw new ToolError(
          `Multiple KiCad boards found in ${dir}: ${availableBoards.join(", ")}. Select a board by passing its absolute .kicad_pcb path.`,
          "precondition",
          { dir, availableBoards },
        );
      }
      const match = boards.find((b) => b.name === opts.boardName);
      if (!match) {
        throw new ToolError(
          `KiCad board "${opts.boardName}" not found in ${dir}. Available boards: ${availableBoards.join(", ")}.`,
          "not_found",
          { dir, availableBoards },
        );
      }
      chosen = match;
    }

    const idHash = createHash("sha256").update(`${dir}\0${chosen.name}`).digest("hex").slice(0, 12);
    const id = `ext_${idHash}`;
    const workspaceDir = resolveExternalWorkspaceDir(`${dir}#${chosen.name}`, this.workspaceRoot());
    const ts = new Date().toISOString();
    const syntheticManifest = ProjectManifest.parse({
      schema: 1,
      id,
      name: chosen.name || basename(dir),
      createdAt: ts,
      updatedAt: ts,
      board: {},
    });

    return {
      id,
      name: syntheticManifest.name,
      dir,
      workspaceDir,
      externalKicad: {
        ...(chosen.boardPro ? { boardPro: chosen.boardPro } : {}),
        ...(chosen.boardSch ? { boardSch: chosen.boardSch } : {}),
        ...(chosen.boardPcb ? { boardPcb: chosen.boardPcb } : {}),
        availableBoards,
      },
      manifest: () => syntheticManifest,
      async updateManifest() {
        throw new ToolError(
          "External KiCad folders are non-destructive; fabdesk.json will not be written into the source tree.",
          "precondition",
        );
      },
    };
  }

  async handle(id: string): Promise<ProjectHandle | null> {
    const cached = this.handles.get(id);
    if (cached) return cached;
    const row = this.repo.get(id);
    if (!row) return null;
    const manifest = await this.readManifest(row.path);
    if (!manifest) return null;
    let current = manifest;
    const store = this;
    const h: ProjectHandle = {
      id: row.id,
      name: row.name,
      dir: await realpath(row.path),
      manifest: () => current,
      async updateManifest(patch) {
        current = ProjectManifest.parse({
          ...current,
          ...patch,
          id: row.id,
          updatedAt: new Date().toISOString(),
        });
        await writeJson(join(row.path, PROJECT_FILES.manifest), current);
        store.repo.upsert({
          id: row.id,
          name: current.name,
          slug: row.slug,
          path: row.path,
          createdAt: current.createdAt,
          updatedAt: current.updatedAt,
        });
        h.name = current.name;
        return current;
      },
    };
    this.handles.set(id, h);
    return h;
  }

  private configureMcp(dir: string) {
    if (!this.opts.mcpCommand) return;
    const [command, ...args] = this.opts.mcpCommand;
    try {
      writeProjectMcp(dir, command, args);
    } catch (error) {
      logger.warn("Could not configure project MCP clients", { dir, error: String(error) });
    }
  }

  async create(name: string, parentDirectory?: string, draft = false): Promise<ProjectDetail> {
    const root = await this.parentRoot(parentDirectory);
    await mkdir(root, { recursive: true });
    const base = draft ? `idea-${newId("draft")}` : slugify(name);
    let slug = base;
    // Reserve a fresh directory atomically; never reuse or overwrite an existing folder.
    for (let i = 2; ; i++) {
      if (this.repo.list().some((project) => project.slug === slug)) { slug = `${base}-${i}`; continue; }
      try { await mkdir(join(root, slug)); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        slug = `${base}-${i}`;
      }
    }
    const dir = join(root, slug);
    const ts = new Date().toISOString();
    const manifest = ProjectManifest.parse({
      schema: 1,
      id: newId("prj"),
      name,
      ...(draft ? { ideaDraft: {} } : {}),
      createdAt: ts,
      updatedAt: ts,
      board: {},
    });
    for (const sub of [
      PROJECT_FILES.sketches,
      PROJECT_FILES.renders,
      PROJECT_FILES.reports,
      PROJECT_FILES.exports,
      PROJECT_FILES.runs,
    ])
      await mkdir(join(dir, sub), { recursive: true });
    await writeJson(join(dir, PROJECT_FILES.manifest), manifest);
    await Bun.write(join(dir, ".gitignore"), ".fabdesk/\nrenders/\nexports/\n" + (this.opts.mcpCommand ? projectMcpIgnores : ""));
    if (!draft) this.configureMcp(dir);
    // Concurrent creations in different parents may reserve the same basename.
    const registeredSlug = this.repo.list().some((project) => project.slug === slug) ? `${slug}-${manifest.id}` : slug;
    this.repo.upsert({ id: manifest.id, name, slug: registeredSlug, path: dir, createdAt: ts, updatedAt: ts });
    if (draft) this.draftIds.add(manifest.id);
    if (this.opts.watch !== false) this.watchDir(manifest.id, dir);
    this.emit({
      ts: Date.now(),
      topic: "project.changed",
      projectId: manifest.id,
      paths: [PROJECT_FILES.manifest],
    });
    return (await this.detail(manifest.id))!;
  }

  /** Promote the same owned workspace; relative attachments and thread ownership do not change. */
  async promoteDraft(id: string, name: string, parentDirectory?: string): Promise<ProjectDetail> {
    if (this.promoting.has(id)) throw new ToolError("Project setup is already in progress.", "precondition");
    this.promoting.add(id);
    let destination: string | null = null;
    try {
      const h = await this.handle(id), row = this.repo.get(id);
      if (!h || !row) throw new ToolError("This idea draft is no longer available.", "not_found");
      if (!h.manifest().ideaDraft) throw new ToolError("This draft already became a project. Reopen it rather than creating a duplicate.", "precondition");
      const root = await this.parentRoot(parentDirectory);
      await mkdir(root, { recursive: true });
      const base = slugify(name);
      let slug = base;
      for (let i = 2; ; i++) {
        if (this.repo.list().some(item => item.id !== id && item.slug === slug)) { slug = `${base}-${i}`; continue; }
        try { await mkdir(join(root, slug)); break; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; slug = `${base}-${i}`; }
      }
      destination = join(root, slug);
      const old = h.manifest();
      const { ideaDraft: _draft, ...rest } = old;
      const manifest = ProjectManifest.parse({ ...rest, name, promotedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      this.unwatch(id);
      try {
        // Replacing our freshly reserved empty folder never merges into an existing project.
        // Windows refuses to rename onto an existing folder, even an empty one.
        if (process.platform === "win32") await rmdir(destination);
        await rename(row.path, destination);
        try {
          await writeJson(join(destination, PROJECT_FILES.manifest), manifest);
          const registeredSlug = this.uniqueSlug(slug, id, row.slug);
          this.repo.upsert({ ...row, slug: registeredSlug, path: destination, name, updatedAt: manifest.updatedAt });
        } catch (error) {
          await writeJson(join(destination, PROJECT_FILES.manifest), old);
          await rename(destination, row.path);
          throw error;
        }
      } catch (error) {
        if (this.opts.watch !== false) this.watchDir(id, row.path);
        throw error;
      }
      this.handles.delete(id);
      this.draftIds.delete(id);
      this.configureMcp(destination);
      if (this.opts.watch !== false) this.watchDir(id, destination);
      destination = null;
      this.emit({ ts: Date.now(), topic: "project.changed", projectId: id, paths: [PROJECT_FILES.manifest] });
      return (await this.detail(id))!;
    } finally {
      // Only our empty reservation is removable; never recursively delete draft contents.
      if (destination) await rmdir(destination).catch(() => {});
      this.promoting.delete(id);
    }
  }

  isPromoting(id: string): boolean { return this.promoting.has(id); }

  /**
   * Register a folder on this computer as a project where it is: nothing is copied or moved.
   * fabPlane adds its manifest and working folders; a manifest already there (or one set aside
   * when the project was removed from the list) is kept, so its history comes back.
   */
  async importFromFolder(opts: { name: string; source: string }): Promise<ProjectDetail> {
    if (!isAbsolute(opts.source)) throw new ToolError("Choose an absolute folder to import", "invalid_args");
    const dir = await realpath(opts.source).catch(() => null);
    if (!dir || !(await stat(dir)).isDirectory()) throw new ToolError("Choose a folder that exists on this computer", "invalid_args");
    // Two imports of one folder would each write its manifest with a different id. No await
    // between the check and the claim.
    if (this.importingFolders.has(dir)) throw new ToolError("This folder is already being imported.", "precondition");
    this.importingFolders.add(dir);
    try { return await this.registerFolder(dir, opts.name); }
    finally { this.importingFolders.delete(dir); }
  }

  private readonly importingFolders = new Set<string>();

  private async registerFolder(dir: string, name: string): Promise<ProjectDetail> {
    const within = (parent: string, child: string) => child === parent || child.startsWith(parent + sep);
    const root = await realpath(this.rootDir).catch(() => this.rootDir);
    if (within(dir, root)) throw new ToolError("This folder holds your fabPlane projects. Choose a single project folder inside it.", "invalid_args");
    for (const row of this.repo.list()) {
      const path = await realpath(row.path).catch(() => row.path);
      if (path === dir) throw new ToolError(`This folder is already the project “${row.name}”.`, "invalid_args");
      if (within(path, dir)) throw new ToolError(`This folder is inside the project “${row.name}”.`, "invalid_args");
      if (within(dir, path)) throw new ToolError(`This folder contains the project “${row.name}”. Choose a folder that holds one project.`, "invalid_args");
    }
    const manifestPath = join(dir, PROJECT_FILES.manifest);
    // A manifest this version cannot read (damaged, or written by a newer fabPlane) is the
    // person's project data: refuse rather than replace it.
    const unreadable = () => new ToolError(`This folder has a ${PROJECT_FILES.manifest} that fabPlane cannot read, so it was left untouched. Update fabPlane, or move that file out of the folder to import it as a new project.`, "precondition");
    let existing = await this.readManifest(dir);
    if (!existing && (await stat(manifestPath).catch(() => null))) throw unreadable();
    if (!existing && (await stat(join(dir, FORGOTTEN_MANIFEST)).catch(() => null))) {
      await rename(join(dir, FORGOTTEN_MANIFEST), manifestPath);
      existing = await this.readManifest(dir);
      if (!existing) {
        await rename(manifestPath, join(dir, FORGOTTEN_MANIFEST));
        throw unreadable();
      }
    }
    const ts = new Date().toISOString();
    const manifest = ProjectManifest.parse(existing
      // A copied project folder carries the id of the project it was copied from.
      ? { ...existing, id: this.repo.get(existing.id) ? newId("prj") : existing.id, name: name, updatedAt: ts }
      : { schema: 1, id: newId("prj"), name: name, createdAt: ts, updatedAt: ts, board: {}, linkedFolder: true });
    for (const sub of [PROJECT_FILES.sketches, PROJECT_FILES.renders, PROJECT_FILES.reports, PROJECT_FILES.exports, PROJECT_FILES.runs])
      await mkdir(join(dir, sub), { recursive: true });
    await writeJson(manifestPath, manifest);
    const slug = slugify(name);
    const registeredSlug = this.repo.list().some((project) => project.slug === slug) ? `${slug}-${manifest.id}` : slug;
    this.repo.upsert({ id: manifest.id, name: name, slug: registeredSlug, path: dir, createdAt: manifest.createdAt, updatedAt: ts });
    if (manifest.ideaDraft) this.draftIds.add(manifest.id);
    if (this.opts.watch !== false) this.watchDir(manifest.id, dir);
    this.emit({ ts: Date.now(), topic: "project.changed", projectId: manifest.id, paths: [PROJECT_FILES.manifest] });
    return (await this.detail(manifest.id))!;
  }

  /** Clone an allowed git URL into the projects root and register it as a fabPlane project. */
  async importFromGit(opts: {
    name: string;
    gitUrl: string;
    clone?: (url: string, dir: string) => Promise<void>;
    parentDirectory?: string;
    signal?: AbortSignal;
    failOnCollision?: boolean;
  }): Promise<ProjectDetail> {
    const root = await this.parentRoot(opts.parentDirectory);
    await mkdir(root, { recursive: true });
    const base = slugify(opts.name);
    let slug = base;
    // Reserve the destination atomically. Only remove directories this call created.
    for (let i = 2; ; i++) {
      try { await mkdir(join(root, slug)); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (opts.failOnCollision) throw new ToolError(`A folder named ${slug} already exists here`, "invalid_args");
        slug = `${base}-${i}`;
      }
    }
    const dir = join(root, slug);
    try {
      opts.signal?.throwIfAborted();
      await (opts.clone ?? ((url, dest) => defaultGitClone(url, dest, opts.signal)))(opts.gitUrl, dir);
      opts.signal?.throwIfAborted();
    } catch (e) {
      await rm(dir, { recursive: true, force: true });
      if (opts.signal?.aborted) throw new ToolError("GitHub import canceled", "unavailable");
      // Git is assumed present. Surface a missing binary only at clone time.
      const missingGit = gitMissingFromClone(e);
      if (missingGit) {
        logger.warn("git missing at clone time", {
          error: e instanceof Error ? e.message : String(e),
          ...(e instanceof Error && "path" in e ? { path: String((e as NodeJS.ErrnoException).path ?? "") } : {}),
        });
        throw new ToolError(missingGit, "unavailable");
      }
      throw new ToolError(
        `could not clone ${opts.gitUrl}: ${e instanceof Error ? e.message : String(e)}`,
        "unavailable",
      );
    }
    let registeredId: string | null = null;
    try {
    const ts = new Date().toISOString();
    const existing = await this.readManifest(dir);
    const manifest = ProjectManifest.parse({
      schema: 1,
      id: newId("prj"),
      name: opts.name,
      createdAt: existing?.createdAt ?? ts,
      updatedAt: ts,
      board: existing?.board ?? {},
      ...(existing?.router ? { router: existing.router } : {}),
    });
    for (const sub of [
      PROJECT_FILES.sketches,
      PROJECT_FILES.renders,
      PROJECT_FILES.reports,
      PROJECT_FILES.exports,
      PROJECT_FILES.runs,
    ]) {
      await mkdir(join(dir, sub), { recursive: true });
    }
    await writeJson(join(dir, PROJECT_FILES.manifest), manifest);
    opts.signal?.throwIfAborted();
    // Slugs are globally unique, but destination folders are scoped to their
    // parent. Allocate the internal name after cloning without renaming the
    // destination the user confirmed. No await between allocation and upsert.
    const registeredSlug = this.repo.list().some((project) => project.slug === slug) ? `${slug}-${manifest.id}` : slug;
    this.repo.upsert({
      id: manifest.id,
      name: opts.name,
      slug: registeredSlug,
      path: dir,
      createdAt: manifest.createdAt,
      updatedAt: ts,
    });
    registeredId = manifest.id;
    if (this.opts.watch !== false) this.watchDir(manifest.id, dir);
    this.emit({
      ts: Date.now(),
      topic: "project.changed",
      projectId: manifest.id,
      paths: [PROJECT_FILES.manifest],
    });
    return (await this.detail(manifest.id))!;
    } catch (error) {
      if (registeredId) { this.unwatch(registeredId); this.handles.delete(registeredId); this.repo.delete(registeredId); }
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  async detail(id: string): Promise<ProjectDetail | null> {
    const row = this.repo.get(id);
    if (!row) return null;
    const h = await this.handle(id);
    if (!h) return null;
    const files = await this.outputGenerationTimes.attach(row.path, id, await this.listFiles(row.path));
    const { slug: _slug, ...summary } = row;
    return { ...summary, ...(h.manifest().ideaDraft ? { isDraft: true } : {}), name: h.name, manifest: h.manifest(), files };
  }

  async delete(id: string, opts: { purge?: boolean } = {}): Promise<boolean> {
    const row = this.repo.get(id);
    if (!row) return false;
    this.unwatch(id);
    this.handles.delete(id);
    this.repo.delete(id);
    if (opts.purge) await rm(row.path, { recursive: true, force: true });
    // Forgetting keeps the files but must survive a restart: `init` re-adopts every directory with a
    // manifest, so the manifest is set aside (restore it to bring the project back).
    else
      await rename(
        join(row.path, PROJECT_FILES.manifest),
        join(row.path, FORGOTTEN_MANIFEST),
      ).catch(() => undefined);
    // Every client keeps its own project list; without this the row lingered on the other device.
    this.emit({ ts: Date.now(), topic: "project.changed", projectId: id, paths: [] });
    return true;
  }

  async rename(id: string, name: string): Promise<ProjectDetail | null> {
    const h = await this.handle(id);
    if (!h) return null;
    await h.updateManifest({ name });
    return this.detail(id);
  }

  async listFiles(dir: string, max = 2000): Promise<FileEntry[]> {
    const out = new Map<string, FileEntry>();
    const walk = async (d: string, target: Map<string, FileEntry>): Promise<void> => {
      if (target.size >= max) return;
      const entries = await readdir(d, { withFileTypes: true }).catch(() => []);
      // A project's immediate files take precedence over nested output history.
      for (const e of entries.filter(entry => entry.isFile())) {
        const abs = join(d, e.name);
        const path = relative(dir, abs).split(sep).join("/");
        if (path === ".mcp.json" || path === ".codex/config.toml" || target.has(path)) continue;
        const listed = out.get(path);
        if (listed) target.set(path, listed);
        else {
          const st = await stat(abs).catch(() => null);
          if (st) target.set(path, { path, size: st.size, mtime: st.mtime.toISOString() });
        }
        if (target.size >= max) return;
      }
      for (const e of entries) {
        if (!e.isDirectory() || [".git", ".fabdesk", "node_modules"].includes(e.name)) continue;
        await walk(join(d, e.name), target);
        if (target.size >= max) return;
      }
    };
    await walk(dir, out);
    if (max > 0 && out.size === max) {
      // Board tools share this bounded inventory. Reserve entries for canonical
      // sources and their drawings even if a large vendor directory was visited first.
      const root = await realpath(dir);
      const directories = new Set(["."]);
      const manifest = await inspectOwnedProjectFile(root, ASSEMBLY_MANIFEST_PATH, 512 * 1024, true).catch(() => null);
      if (manifest?.text) {
        try {
          for (const source of ProjectAssembly.parse(JSON.parse(manifest.text)).sources) {
            if (source.location === "project" && !source.directory.split("/").some(part => [".git", ".fabdesk", "node_modules"].includes(part))) directories.add(source.directory);
          }
        } catch { /* The board-source inspector reports invalid manifests. */ }
      }
      const priority = new Map<string, FileEntry>();
      for (const directory of directories) {
        for (const name of [PROJECT_FILES.boardPcb, PROJECT_FILES.boardSch, "renders/pcb.svg", "renders/schematic.svg", "renders/board.glb", "renders/board-layers.json"]) {
          const path = directory === "." ? name : directory + "/" + name;
          const listed = out.get(path);
          if (listed) { priority.set(path, listed); continue; }
          const absolute = resolve(root, path);
          if (await realpath(absolute).catch(() => null) !== absolute) continue;
          const info = await stat(absolute).catch(() => null);
          if (info?.isFile()) priority.set(path, { path, size: info.size, mtime: info.mtime.toISOString() });
        }
      }
      // Review, downloads and the library consume this same inventory. Give
      // owned output folders the remaining slots before unrelated vendor files.
      for (const directory of directories) {
        for (const folder of [PROJECT_FILES.renders, PROJECT_FILES.exports]) {
          if (priority.size >= max) break;
          const absolute = resolve(root, directory, folder);
          if (await realpath(absolute).catch(() => null) === absolute) await walk(join(dir, directory, folder), priority);
        }
      }
      const reserved = [...priority.values(), ...Array.from(out.values()).filter(file => !priority.has(file.path))];
      return reserved.slice(0, max).sort((a, b) => a.path.localeCompare(b.path));
    }
    return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  private async readManifest(dir: string): Promise<ProjectManifest | null> {
    try {
      const raw = JSON.parse(await readFile(join(dir, PROJECT_FILES.manifest), "utf8"));
      const parsed = ProjectManifest.safeParse(raw);
      if (!parsed.success) {
        logger.warn("invalid fabdesk.json ignored", {
          dir,
          issue: parsed.error.issues[0]?.message,
        });
        return null;
      }
      return parsed.data;
    } catch {
      return null;
    }
  }

  private watchDir(id: string, dir: string): void {
    if (this.watchers.has(id)) return;
    try {
      const w = watch(dir, { recursive: true }, (_ev, filename) => {
        const rel = filename ? String(filename).split(sep).join("/") : "";
        if (rel.startsWith(".fabdesk/") || rel.endsWith(".tmp") || rel.startsWith(".git/")) return;
        this.queueChange(id, rel || ".");
      });
      w.on("error", (e) => logger.warn("fs.watch error", { id, error: e.message }));
      this.watchers.set(id, w);
    } catch (e) {
      logger.warn("fs.watch unavailable", {
        dir,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  private queueChange(id: string, path: string): void {
    const ms = this.opts.debounceMs ?? 250;
    const pending = this.pendingChanges.get(id);
    if (pending) {
      pending.paths.add(path);
      return;
    }
    const paths = new Set([path]);
    const timer = setTimeout(() => {
      this.pendingChanges.delete(id);
      this.handles.get(id); // keep handle cache; manifest edits are re-read lazily below
      if (paths.has(PROJECT_FILES.manifest)) this.handles.delete(id);
      // This updates list recency only. A disk I/O failure must not kill the
      // daemon or prevent the client from refreshing files that already changed.
      try {
        this.repo.touch(id);
      } catch (error) {
        const code = error instanceof Error && "code" in error ? error.code : undefined;
        if (typeof code !== "string" || (code !== "SQLITE_IOERR" && !code.startsWith("SQLITE_IOERR_")))
          throw error;
        logger.warn("project watch could not update recency", { code });
      }
      try {
        this.emit({
          ts: Date.now(),
          topic: "project.changed",
          projectId: id,
          paths: [...paths].slice(0, 100),
        });
      } catch (e) {
        logger.warn("project.changed emit failed", {
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }, ms);
    this.pendingChanges.set(id, { paths, timer });
  }

  private unwatch(id: string): void {
    this.watchers.get(id)?.close();
    this.watchers.delete(id);
    const p = this.pendingChanges.get(id);
    if (p) clearTimeout(p.timer);
    this.pendingChanges.delete(id);
  }

  close(): void {
    for (const id of [...this.watchers.keys()]) this.unwatch(id);
  }
}

export function requireProject(h: ProjectHandle | null, ref: string): ProjectHandle {
  if (!h) throw new ToolError(`project not found: ${ref}`, "not_found");
  return h;
}

/** True when spawn failed because `git` is not on PATH (Bun/Node ENOENT). */
export function gitMissingFromClone(error: unknown): string | null {
  const err = error as NodeJS.ErrnoException;
  const message = error instanceof Error ? error.message : String(error);
  const spawnGit = err?.syscall === "spawn git" || err?.path === "git";
  if (
    (err?.code === "ENOENT" && spawnGit) ||
    /executable not found in \$PATH:\s*"?git"?/i.test(message)
  ) {
    return "Git is not installed or is not on your PATH. Install Git, then try cloning again.";
  }
  return null;
}

/**
 * `full` fetches every file of every commit up front instead of on demand. A private repository
 * needs that: the later on-demand fetches would run without the credentials this clone was given.
 */
export async function defaultGitClone(url: string, dir: string, signal?: AbortSignal, options: { env?: NodeJS.ProcessEnv; full?: boolean } = {}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    // Full history without every old file: Board History lists commits at once and fetches a revision when it is opened.
    const child = spawn("git", ["-c", "credential.helper=", "clone", ...(options.full ? [] : ["--filter=blob:none"]), "--progress", url, dir], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...options.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
      ...(signal ? { signal } : {}),
    });
    let stderr = "";
    let processError: Error | undefined;
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    // Abort emits an error before Git has exited. Let close settle the promise so
    // import cleanup cannot race with the child's remaining filesystem writes.
    child.on("error", (error) => { processError = error; });
    child.on("close", (code) => {
      if (processError) reject(processError);
      else if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `git clone exited ${code}`));
    });
  });
}
