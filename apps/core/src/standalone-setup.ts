import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parseNativeSchematic, runKicadCli, type KicadCli } from "@fabdesk/kicad";
import { type ProjectHandle, ToolError } from "@fabdesk/tools";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { z } from "zod/v4";

type Files = Map<string, Buffer | string>;

async function blankFiles(cli: KicadCli | null, signal: AbortSignal): Promise<Files> {
  if (!cli) throw Error("Project creation needs KiCad CLI. Install fabPlane or configure KICAD_CLI.");
  // Ask the selected KiCad build for its native format.
  const temp = await mkdtemp(join(tmpdir(), "fabplane-blank-"));
  try {
    const files: Files = new Map([["board.kicad_pro", "{}\n"]]);
    for (const [kind, text] of [
      ["pcb", '(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) (paper "A4"))'],
      ["sch", `(kicad_sch (version 20250114) (generator "eeschema") (uuid "${randomUUID()}")
        (paper "A4") (lib_symbols) (sheet_instances (path "/" (page "1"))))`],
    ] as const) {
      const file = "board.kicad_" + kind;
      const path = join(temp, file);
      await writeFile(path, text);
      await runKicadCli(cli, [kind, "upgrade", path], { signal, cwd: temp });
      files.set(file, await readFile(path));
    }
    return files;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

// Only adopt native design files, never the source's scripts, settings or links.
async function nativeFiles(source: ProjectHandle): Promise<Files> {
  const { boardPcb, boardSch, boardPro } = source.externalKicad!;
  if (!boardPcb || !boardSch || !boardPro) throw Error("Select matching KiCad project, schematic and PCB files.");
  const files: Files = new Map();
  const owners = new Map<string, string>();
  async function add(name: string, target: string) {
    const key = target.toLowerCase();
    if (owners.get(key) === name) return;
    if (owners.has(key)) throw Error("Conflicting KiCad filenames for " + target);
    owners.set(key, name);
    const path = join(source.dir, name);
    if (!(await lstat(path)).isFile()) throw Error("Expected a regular file: " + name);
    const data = await readFile(path);
    files.set(target, data);
    if (key.endsWith(".kicad_sch")) {
      for (const { filename } of parseNativeSchematic(data.toString()).sheets) {
        if (!/^[^\\/:]+\.kicad_sch$/i.test(filename) || filename === boardSch)
          throw Error("Import requires adjacent, independent sheet files: " + filename);
        await add(filename, filename);
      }
    }
  }
  await add(boardPcb, "board.kicad_pcb");
  await add(boardSch, "board.kicad_sch");
  await add(boardPro, "board.kicad_pro");
  const entries = await readdir(source.dir);
  const rules = boardPcb.replace(/\.kicad_pcb$/i, ".kicad_dru");
  if (entries.includes(rules)) await add(rules, "board.kicad_dru");
  // Preserve project library tables so imported boards keep clean DRC/ERC and footprint links (#185).
  for (const tableFile of ["fp-lib-table", "sym-lib-table"]) {
    if (entries.includes(tableFile)) await add(tableFile, tableFile);
  }
  return files;
}

async function approve(server: McpServer, source: ProjectHandle, dir: string, approved?: string) {
  if (approved && isAbsolute(approved)) {
    const parent = await realpath(dirname(resolve(approved)));
    if (join(parent, basename(resolve(approved))) === dir) return;
  }
  const caps = server.server.getClientCapabilities()?.elicitation;
  if (!caps || (!("form" in caps) && Object.keys(caps).length) || process.env["FABDESK_NONINTERACTIVE"] === "1")
    throw Error("Import needs user approval. Have the user start this server with --approve-import-copy \"" + dir + "\".");
  const response = await server.server.elicitInput({
    mode: "form",
    message: `Copy the saved design ${join(source.dir, source.externalKicad!.boardPcb!)} into ${dir} and enable editing there? The original stays read-only.`,
    requestedSchema: {
      type: "object", properties: { confirm: { type: "boolean", title: "Approve editable copy" } }, required: ["confirm"],
    },
  });
  if (response.action !== "accept" || response.content?.["confirm"] !== true) throw Error("Import declined.");
}

export function registerStandaloneSetup(server: McpServer, opts: {
  directory: string;
  source: ProjectHandle | null;
  approved?: string;
  cli: (signal: AbortSignal) => Promise<KicadCli | null>;
  activate: (dir: string) => Promise<void>;
}) {
  const source = opts.source;
  const suggested = source && (opts.approved ?? source.dir + "-fabplane");
  let busy = false;
  const tool = server.registerTool(source ? "project_import_copy" : "project_create", {
    description: source
      ? "With user approval, copy this design to a new sibling folder and edit the copy. Omit destination to use the suggested directory."
      : "Initialize this selected empty directory as an editable FabPlane board and select it for this session. Then use circuit_build.",
    inputSchema: (source ? { destination: z.string().min(1).optional().describe("New sibling folder. Default is " + suggested) } : {}) as ZodRawShapeCompat,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async (args, extra) => initialize(args["destination"], extra.signal));

  async function initialize(destination: unknown, signal: AbortSignal) {
    if (busy) throw new ToolError("Project setup already started.", "precondition");
    busy = true;
    let dir = opts.directory;
    let created = false;
    const written: string[] = [];
    try {
      if (source) {
        const dest = String(destination ?? suggested);
        if (!isAbsolute(dest) || await realpath(dirname(resolve(dest))) !== dirname(source.dir))
          throw Error("Choose an absolute path to a new folder beside the source.");
        dir = join(dirname(source.dir), basename(resolve(dest)));
        await approve(server, source, dir, opts.approved);
      }
      const files = source ? await nativeFiles(source) : await blankFiles(await opts.cli(signal), signal);
      signal.throwIfAborted();
      if (source) {
        await mkdir(dir, { mode: 0o700 });
        created = true;
      } else if (await realpath(dir) !== dir || (await readdir(dir)).length) {
        throw Error("The selected folder must still be empty.");
      }
      const now = new Date().toISOString();
      files.set("fabdesk.json", JSON.stringify({
        schema: 1, id: "prj_" + randomUUID(), name: basename(dir), board: {}, createdAt: now, updatedAt: now,
      }, null, 2) + "\n");
      for (const [name, data] of files) {
        const path = join(dir, name);
        await writeFile(path, data, { flag: "wx" });
        written.push(path);
      }
      await opts.activate(dir);
      tool.disable();
      const result = { project: dir, access: "edit", files: [...files.keys()] };
      return { structuredContent: result, content: [{ type: "text" as const, text: JSON.stringify(result) + "\nRefresh tools/list and verify fabplane_status. Reconnect with --project pointing to this directory if needed." }] };
    } catch (error) {
      for (const path of written) await unlink(path).catch(() => {});
      if (created) await rmdir(dir).catch(() => {});
      busy = false;
      throw error;
    }
  }
  return (signal: AbortSignal) => initialize(undefined, signal);
}
