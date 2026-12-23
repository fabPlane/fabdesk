/** Test-only helpers for the fab_mill add-on: a tiny tar writer and a mock GitHub release server. */
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

export interface TarEntry {
  name: string;
  /** "0" file (default), "5" directory, "1" hard link, "2" symlink, "x" pax, "L" GNU long name, … */
  type?: string;
  data?: Buffer | string;
  mode?: number;
  linkname?: string;
  /** Write this checksum instead of the correct one. */
  badChecksum?: boolean;
}

function field(block: Buffer, offset: number, length: number, value: string): void {
  Buffer.from(value, "utf8").copy(block, offset, 0, length);
}

function octalField(block: Buffer, offset: number, length: number, value: number): void {
  field(block, offset, length, value.toString(8).padStart(length - 1, "0") + "\0");
}

export function tarHeader(entry: TarEntry, size: number): Buffer {
  const block = Buffer.alloc(512);
  field(block, 0, 100, entry.name);
  octalField(block, 100, 8, entry.mode ?? (entry.type === "5" ? 0o755 : 0o644));
  octalField(block, 108, 8, 0);
  octalField(block, 116, 8, 0);
  octalField(block, 124, 12, size);
  octalField(block, 136, 12, 0);
  block.fill(0x20, 148, 156);
  field(block, 156, 1, entry.type ?? "0");
  if (entry.linkname) field(block, 157, 100, entry.linkname);
  field(block, 257, 6, "ustar\0");
  field(block, 263, 2, "00");
  let sum = 0;
  for (const byte of block) sum += byte;
  if (entry.badChecksum) sum += 1;
  field(block, 148, 8, sum.toString(8).padStart(6, "0") + "\0 ");
  return block;
}

export function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let length = body.length + 1;
  while (String(length).length + body.length !== length) length = String(length).length + body.length;
  return `${length}${body}`;
}

/** Raw (uncompressed) tar with the standard two-block trailer. */
export function tar(entries: TarEntry[], trailer = true): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? "", "utf8");
    parts.push(tarHeader(entry, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  if (trailer) parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export function tarGz(entries: TarEntry[], trailer = true): Buffer {
  return gzipSync(tar(entries, trailer));
}

export function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export const TEST_COMMIT = "f02fd97be1ddb4818a620aec1a589cf081c6952c";

/** A release archive in fab_mill's layout: entry, addon.json, examples/. */
export function addonArchive(opts: {
  target: string;
  entry: string;
  entryData: Buffer | string;
  version?: string;
  commit?: string;
  /** Override the SHA-256 written into addon.json. */
  addonSha?: string;
  extra?: TarEntry[];
}): Buffer {
  const version = opts.version ?? "0.1.0";
  const addon = {
    format: 1,
    name: "fab-mill",
    version,
    commit: opts.commit ?? TEST_COMMIT,
    target: opts.target,
    entry: opts.entry,
    sha256: opts.addonSha ?? sha256(opts.entryData),
    run: opts.target === "portable" ? ["bun", opts.entry, "--port", "{port}", "--host", "127.0.0.1"] : [`./${opts.entry}`, "--port", "{port}", "--host", "127.0.0.1"],
    health: "/bridge/health",
    builtAt: "2026-12-18T16:29:57.665Z",
  };
  return tarGz([
    { name: "addon.json", data: JSON.stringify(addon, null, 2) },
    { name: "examples/", type: "5" },
    { name: "examples/sample-board/", type: "5" },
    { name: "examples/sample-board/sample.drl", data: "M48\nT1C0.8\n%\nM30\n" },
    { name: opts.entry, data: opts.entryData, mode: opts.target === "portable" ? 0o644 : 0o755 },
    ...(opts.extra ?? []),
  ]);
}

export function manifestFor(
  base: string,
  archives: Record<string, { archive: Buffer; entry: string }>,
  version = "0.1.0",
): Record<string, unknown> {
  return {
    format: 1,
    version,
    tag: `v${version}`,
    commit: TEST_COMMIT,
    artifacts: Object.fromEntries(
      Object.entries(archives).map(([target, { archive, entry }]) => [
        target,
        {
          filename: `fab-mill-${target}.tar.gz`,
          url: `${base}fab-mill-${target}.tar.gz`,
          sha256: sha256(archive),
          size: archive.length,
          entry,
        },
      ]),
    ),
  };
}

/** Node-style server script that answers like fab_mill: `/bridge/health`, `/` and `/bridge`. */
export const FAKE_FAB_MILL_SERVER = `
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]);
const host = args[args.indexOf("--host") + 1];
if (host !== "127.0.0.1") { console.error("expected --host 127.0.0.1"); process.exit(2); }
if (process.env.GITHUB_TOKEN || process.env.GH_TOKEN) { console.error("credential leaked"); process.exit(3); }
const server = Bun.serve({
  port, hostname: host,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/bridge/health") return Response.json({ ok: true, name: "fab-mill", version: "0.1.0" });
    if (url.pathname === "/bridge") return Response.json({ mcp: "/bridge/mcp", events: "/bridge/events" });
    return new Response("<!doctype html><title>fab_mill</title><h1>fab_mill</h1>", { headers: { "content-type": "text/html" } });
  },
});
console.log("fab_mill listening on " + server.url);
process.on("SIGTERM", () => { server.stop(true); process.exit(0); });
`;
