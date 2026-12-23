/**
 * Shared access policy (`review` vs `edit`) and external workspace resolution.
 * Enforced in core services and ToolRegistry so MCP, CLI, and Desktop share one boundary.
 */
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve, relative, isAbsolute, sep, dirname } from "node:path";
import { copyFile, mkdir, mkdtemp, readdir, realpath } from "node:fs/promises";
import {
  type ToolContext,
  ToolError,
  ToolRegistry,
  type ProjectHandle,
  type ToolDef,
} from "./registry";

export type AccessMode = "edit" | "review";

export function parseAccessMode(value: unknown, fallback: AccessMode = "edit"): AccessMode {
  if (value === undefined || value === null || value === "") return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "review" || normalized === "readonly" || normalized === "read-only") {
    return "review";
  }
  if (normalized === "edit" || normalized === "write" || normalized === "default") {
    return "edit";
  }
  throw new ToolError(
    `Invalid access mode "${String(value)}": expected "edit" or "review".`,
    "invalid_args",
  );
}

/**
 * Tools that write only to the external workspace in `review` mode and guard mutating options
 * (`upgradePre10`, `kind: "publish"`, etc.) via `assertEditAccess`.
 */
export const REVIEW_CAPABLE_TOOLS: ReadonlySet<string> = new Set([
  "fabplane_status",
  "read_guide",
  "python_info",
  "python_exec",
  "project_status",
  "pcb_inspect",
  "schematic_inspect",
  "bom_extract",
  "parts_search",
  "part_describe",
  "board_check",
  "render_view",
]);

/**
 * In `review` mode only read/inspect/check/render/search tools without local code/shell execution
 * are allowed. Mutating tools, optional write packs, and `localOnly` escapes are denied.
 */
export function isToolAllowedInMode(def: ToolDef, mode: AccessMode): boolean {
  if (mode === "edit") return true;
  if (def.localOnly) return false;
  return REVIEW_CAPABLE_TOOLS.has(def.name);
}

/** Enforce tool-level access policy at execution time (blocks direct calls even if bypassed in discovery). */
export function assertToolAllowedInMode(def: ToolDef, mode: AccessMode): void {
  if (isToolAllowedInMode(def, mode)) return;
  throw new ToolError(
    `Tool "${def.name}" is disabled in review (read-only) mode. Restart without --mode review to make edits.`,
    "precondition",
    { accessMode: mode, tool: def.name, blockedAction: def.name },
  );
}

/** Guard for mutating options or sub-actions inside tools that otherwise support read-only inspection. */
export function assertEditAccess(
  ctx: { accessMode?: AccessMode; project?: ProjectHandle | null },
  action = "modify project files",
): void {
  if ((ctx.accessMode ?? "edit") === "review") {
    throw new ToolError(`Cannot ${action} in review (read-only) mode.`, "precondition", {
      accessMode: "review",
      blockedAction: action,
    });
  }
}

/** Build a new ToolRegistry advertising only the tools permitted by `mode`. */
export function filterRegistryForAccessMode(
  registry: ToolRegistry,
  mode: AccessMode,
): ToolRegistry {
  if (mode === "edit") return registry;
  return new ToolRegistry(registry.list().filter((def) => isToolAllowedInMode(def, mode)));
}

/**
 * Compute an external workspace directory completely outside `sourceDir` for reports, renders,
 * backups, temporary upgrades, lockfiles, and subprocess outputs.
 */
export function resolveExternalWorkspaceDir(sourceDir: string, baseDir?: string): string {
  const realOrAbs = resolve(sourceDir);
  const hash = createHash("sha256").update(realOrAbs).digest("hex").slice(0, 16);
  const root = baseDir ? resolve(baseDir) : join(tmpdir(), "fabdesk-workspaces");
  return join(root, hash);
}

/**
 * Where reports, renders, lockfiles, and scratch outputs should be written for a project.
 * Always routes outside the source tree for external KiCad folders or `review` mode.
 */
export function projectOutputRoot(project: ProjectHandle, mode: AccessMode = "edit"): string {
  if (project.workspaceDir) return project.workspaceDir;
  if (mode === "review") return resolveExternalWorkspaceDir(project.dir);
  return project.dir;
}

/** Native helpers assume a writable board.* project. Isolate each review call, including
 * subprocess side effects. Never follow input links or copy stale generated reports. */
export async function isolateReview(ctx: ToolContext): Promise<ToolContext> {
  if (ctx.accessMode !== "review") return ctx;
  const project = ctx.project ?? ctx.requireProject();
  if (project.reviewSource) return ctx;
  const source = await realpath(project.dir);
  const root = projectOutputRoot(project, "review");
  const outside = (dest: string) => {
    const rel = relative(source, dest);
    if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
      throw new ToolError("Review workspace overlaps source", "precondition");
  };
  outside(resolve(root));
  let ancestor = root;
  while (true) {
    try {
      outside(resolve(await realpath(ancestor), relative(ancestor, root)));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(ancestor) === ancestor)
        throw error;
      ancestor = dirname(ancestor);
    }
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  outside(await realpath(root));
  const dir = await mkdtemp(join(root, "review-"));
  const ext = project.externalKicad;
  const names = new Map<string, string>();
  if (ext) {
    if (ext.boardPcb)
      names.set(ext.boardPcb.replace(/\.kicad_pcb$/i, ".intent.json"), "board.intent.json");
    for (const file of [ext.boardPro, ext.boardPcb, ext.boardSch, project.name + ".kicad_dru"])
      if (file) names.set(file, "board" + file.slice(file.lastIndexOf(".")));
  }
  async function copy(folder: string) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (
        entry.name.startsWith(".") ||
        ["node_modules", "reports", "renders", "exports", "backups"].includes(entry.name)
      )
        continue;
      const from = join(folder, entry.name);
      if (entry.isDirectory()) {
        await copy(from);
        continue;
      }
      if (
        !entry.isFile() ||
        !/(?:\.kicad_(?:sch|pcb|pro|dru|sym|mod)|-lib-table|\.(?:step|stp|wrl|intent\.json)|^(?:board\.components|circuit\.netlist|project\.parts|fabplane\.assembly|fabdesk)\.json)$/i.test(
          entry.name,
        )
      )
        continue;
      const path = relative(source, from);
      if (
        ext &&
        folder === source &&
        !names.has(path) &&
        (/\.kicad_(?:pcb|pro|dru)$/i.test(path) ||
          /\.intent\.json$/i.test(path) ||
          path === "board.kicad_sch")
      )
        continue;
      const dest = join(dir, names.get(path) ?? path);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(from, dest);
    }
  }
  await copy(source);
  const { externalKicad, ...base } = project;
  const isolated: ProjectHandle = {
    ...base,
    dir,
    workspaceDir: dir,
    reviewSource: source,
    manifest: () => project.manifest(),
    updateManifest: async () => {
      throw new ToolError("Read-only review", "precondition");
    },
  };
  return { ...ctx, project: isolated, requireProject: () => isolated };
}
