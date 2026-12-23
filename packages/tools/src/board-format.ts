import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLossless, printLossless, topLevelSpans, type LList } from "@fabdesk/board-workflow";
import { runKicadCli, type KicadCli } from "@fabdesk/kicad";
import { ToolError } from "./registry";

const targets = new Map([
  ["20241229", "9.0"],
  ["20260206", "10.0"],
]);

function version(bytes: Buffer) {
  const header = bytes.toString("utf8", 0, 256);
  if (!/^\s*\(kicad_pcb\s/.test(header)) return undefined;
  const usual = /^\s*\(kicad_pcb\s+\(version\s+(\d{8})\s*\)/.exec(header);
  if (usual) return usual[1];
  // Hand-authored boards can have other fields before the version.
  const text = bytes.toString();
  const span = topLevelSpans(text, "version")[0];
  return span && /^\(version\s+(\d{8})\s*\)$/.exec(text.slice(span.start, span.end))?.[1];
}

function atom(node: LList, index: number) {
  const item = node.items[index];
  return item && "raw" in item ? item.raw : undefined;
}

function children(node: LList, name: string) {
  return node.items.filter((x): x is LList => "items" in x && atom(x, 0) === name);
}

function uuid(node: LList) {
  const id = children(node, "uuid")[0];
  return id && atom(id, 1)?.replace(/^"|"$/g, "");
}

function* polygons(root: LList) {
  for (const fp of children(root, "footprint")) {
    const parent = uuid(fp);
    if (!parent) continue;
    for (const poly of children(fp, "fp_poly")) {
      const id = uuid(poly);
      const pts = children(poly, "pts")[0];
      if (id && pts) yield { key: parent + "/" + id, pts };
    }
  }
}

// KiCad's native save elides an explicit closing vertex. Only restore it on the
// same graphic when every other vertex still agrees. Never transplant a whole
// footprint: doing so can undo a flip, pad changes or a net-code remapping.
export function restorePolygonClosures(source: string, exported: string): string {
  const original = new Map<string, LList>();
  for (const { key, pts } of polygons(parseLossless(source.replace(/^\uFEFF/, "")).root))
    original.set(key, pts);
  const board = parseLossless(exported);
  if (atom(board.root, 0) !== "kicad_pcb" || board.tail.trim())
    throw new Error("Invalid exported board");
  const point = (p: LList) => JSON.stringify([atom(p, 1), atom(p, 2)]);
  for (const { key, pts } of polygons(board.root)) {
    const old = original.get(key);
    if (!old || old.items.length !== pts.items.length + 1) continue;
    const a = children(old, "xy"),
      b = children(pts, "xy");
    if (
      b.length >= 3 &&
      a.length === old.items.length - 1 &&
      b.length === pts.items.length - 1 &&
      point(a[0]!) === point(a[b.length]!) &&
      b.every((p, i) => point(p) === point(a[i]!))
    ) {
      pts.items = old.items;
    }
  }
  return printLossless(board);
}

/** Prepare publication bytes in isolation. Callers still own the final lock and revision checks. */
export async function compatibleBoardBytes(
  source: Buffer,
  candidate: Buffer,
  resolveCli: () => Promise<KicadCli | null>,
  signal?: AbortSignal,
): Promise<Buffer> {
  const from = version(source),
    saved = version(candidate);
  if (!from || from === saved) return candidate;
  const target = targets.get(from);
  if (!target || !saved || saved < from) {
    throw new ToolError(
      `Refusing PCB format change ${from} → ${saved ?? "unknown"}. Open a separate copy in the intended KiCad version before editing.`,
      "precondition",
    );
  }
  const cli = await resolveCli();
  if (!cli)
    throw new ToolError(
      `Preserving KiCad ${target} requires a CLI with pcb downgrade.`,
      "precondition",
    );
  const dir = await mkdtemp(join(tmpdir(), "fabdesk-pcb-format-"));
  try {
    const input = join(dir, "native.kicad_pcb"),
      output = join(dir, "saved.kicad_pcb");
    const report = join(dir, "compatibility.txt");
    await writeFile(input, candidate);
    const opts = { cwd: dir, ...(signal ? { signal } : {}) };
    // Without --force KiCad refuses lossy exports. Also require an explicit clean report.
    await runKicadCli(
      cli,
      ["pcb", "downgrade", "--target", target, "--report", report, "-o", output, input],
      opts,
    );
    const summary = await readFile(report, "utf8");
    const lines = summary.split(/\r?\n/);
    if (
      !lines.includes("Target: KiCad " + target) ||
      !["Approximate", "Drop", "Cannot export"].every((label) => lines.includes(label + ": 0"))
    ) {
      throw new Error("Compatibility report missing or lossy: " + summary.slice(0, 600));
    }
    const bytes = await readFile(output);
    if (version(bytes) !== from) throw new Error("Exporter returned the wrong PCB format");
    const restored = restorePolygonClosures(source.toString(), bytes.toString());
    await writeFile(output, restored);
    // Load the exact final bytes. A matching stock reader can be pinned independently of the IPC engine.
    const reader = process.env[`FABDESK_KICAD_${target.split(".")[0]}_CLI`];
    const path = reader || Bun.which("kicad-cli");
    let check = cli;
    if (path) {
      const stock = { ...cli, path };
      const result = await runKicadCli(stock, ["version"], opts);
      if (result.stdout.trim().startsWith(target + ".")) check = stock;
      else if (reader) throw new Error("Configured validation CLI does not match KiCad " + target);
    }
    await runKicadCli(
      check,
      ["pcb", "export", "pos", "-o", join(dir, "positions.pos"), output],
      opts,
    );
    return Buffer.from(restored);
  } catch (error) {
    signal?.throwIfAborted();
    throw new ToolError(
      `Cannot preserve KiCad ${target} board format. Use a compatible CLI or explicitly migrate a copy first. ${error instanceof Error ? error.message : error}`,
      "precondition",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
