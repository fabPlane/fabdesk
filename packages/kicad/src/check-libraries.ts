import { existsSync } from "node:fs";
import { mkdtemp, rm, readFile, writeFile, lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { parseLibraryTable, isManagedLibraryRow, type ProjectLibraryRow } from "./library-tables";

/** Only remap canonical FabPlane-installed rows in a disposable check.
 * Never inspect a path supplied by a board, or rewrite the user's library tables. */
export function checkLibraryRow(kind: "symbol" | "footprint", row: ProjectLibraryRow) {
  const root = process.env[kind === "symbol" ? "KICAD_SYMBOL_DIR" : "KICAD_FOOTPRINT_DIR"];
  if (!root || !isAbsolute(root) || !/^[\w.+-]+$/.test(row.name) || isManagedLibraryRow(kind, row))
    return row;
  const leaf = row.name + (kind === "symbol" ? ".kicad_sym" : ".pretty");
  const source = row.uri.replaceAll("\\", "/");
  const suffix = "/resources/pcb/libraries/" + kind + "s/" + leaf;
  if (
    !/^(?:[a-z]:\/|\/)/i.test(source) ||
    !source.endsWith(suffix) ||
    !/(?:^|\/)(?:fabplane|fabdesk)(?:\.app\/Contents)?$/i.test(source.slice(0, -suffix.length))
  )
    return row;
  const current = { ...row, uri: resolve(root, leaf).replaceAll("\\", "/") };
  return isManagedLibraryRow(kind, current) && existsSync(current.uri) ? current : row;
}

async function localFile(dir: string, file: string) {
  const path = join(dir, file);
  const info = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "ENOENT") throw e;
    return null;
  });
  if (!info) return;
  if (!info.isFile() || info.isSymbolicLink() || info.size > 128 * 1024 * 1024)
    throw Error("Unsupported check input");
  return readFile(path, "utf8");
}

/** Use a complete flat project or fall back to KiCad's original project context.
 * Keep the source text and any unknown table fields unchanged except the exact URI tokens. */
export async function withCheckLibraries<T>(
  source: string,
  run: (path: string) => Promise<T>,
): Promise<T> {
  if (!process.env["KICAD_SYMBOL_DIR"] && !process.env["KICAD_FOOTPRINT_DIR"]) return run(source);
  const dir = dirname(source),
    stem = basename(source).replace(/\.kicad_(pcb|sch)$/, "");
  const staged = new Map<string, string>();
  let changed = false;
  try {
    for (const [file, kind] of [
      ["fp-lib-table", "footprint"],
      ["sym-lib-table", "symbol"],
    ] as const) {
      let text = await localFile(dir, file);
      if (!text) continue;
      const rows = parseLibraryTable(text);
      const paths = new Map<string, string>();
      for (const row of rows) {
        const mapped = checkLibraryRow(kind, row);
        if (mapped === row) {
          if (!isAbsolute(row.uri) && !/^[a-z]:\//i.test(row.uri)) return run(source);
          continue;
        }
        if (rows.filter((r) => r.uri === row.uri).length !== 1) continue;
        paths.set(row.uri, mapped.uri);
      }
      if (paths.size) {
        text = text.replace(
          /(\(uri\s+)("(?:[^"\\]|\\.)*")(\s*\))/g,
          (original: string, before: string, literal: string, after: string) => {
            const replacement = paths.get(JSON.parse(literal));
            if (!replacement) return original;
            changed = true;
            return before + JSON.stringify(replacement) + after;
          },
        );
      }
      staged.set(file, text);
    }
    if (!changed) return run(source);
    for (const ext of [".kicad_pcb", ".kicad_sch", ".kicad_pro", ".kicad_dru"]) {
      const text = await localFile(dir, stem + ext);
      if (text === undefined) continue;
      if (ext === ".kicad_sch" && /\(sheet\s/.test(text)) return run(source);
      staged.set(stem + ext, text);
    }
    if (!staged.has(basename(source))) return run(source);
    // KiCad ERC only consults project tables with a matching project file.
    if (!staged.has(stem + ".kicad_pro")) staged.set(stem + ".kicad_pro", "{}");
  } catch {
    return run(source);
  }
  const scratch = await mkdtemp(join(tmpdir(), "fabplane-check-libs-"));
  try {
    for (const [name, text] of staged) await writeFile(join(scratch, name), text);
    return await run(join(scratch, basename(source)));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
