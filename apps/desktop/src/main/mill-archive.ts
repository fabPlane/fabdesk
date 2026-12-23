/**
 * Safe extraction of fab_mill release archives (`.tar.gz`). The archive has already passed its
 * SHA-256 check, but extraction still trusts nothing in it: only regular files and directories are
 * created (no symlinks, hard links, devices or FIFOs), every path is relative and stays inside the
 * destination, duplicates and case-folded collisions are rejected, and the total unpacked size and
 * entry count are bounded. Files are opened with `wx`, so nothing pre-existing is ever overwritten.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createGunzip } from "node:zlib";

const BLOCK = 512;
const MAX_PAX_BYTES = 64 * 1024;

export interface ExtractLimits {
  /** Upper bound on the sum of regular-file sizes. */
  maxBytes: number;
  maxEntries?: number;
}

export interface ExtractedEntry {
  path: string;
  type: "file" | "directory";
  size: number;
  mode: number;
}

/** Byte reader over the gunzipped stream; returns exactly `n` bytes or fails on truncation. */
class Reader {
  private buffer: Buffer = Buffer.alloc(0);
  constructor(private readonly source: AsyncIterator<Buffer>) {}

  private async fill(n: number): Promise<boolean> {
    while (this.buffer.length < n) {
      const next = await this.source.next();
      if (next.done) return false;
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, next.value]) : next.value;
    }
    return true;
  }

  /** `n` bytes, or null at a clean end of stream (nothing buffered). */
  async take(n: number): Promise<Buffer | null> {
    if (!(await this.fill(n))) {
      if (this.buffer.length === 0) return null;
      throw new Error("Truncated add-on archive");
    }
    const out = this.buffer.subarray(0, n);
    this.buffer = this.buffer.subarray(n);
    return out;
  }

  async *chunks(n: number): AsyncGenerator<Buffer> {
    let left = n;
    while (left > 0) {
      if (this.buffer.length === 0) {
        const next = await this.source.next();
        if (next.done) throw new Error("Truncated add-on archive");
        this.buffer = next.value;
      }
      const piece = this.buffer.subarray(0, Math.min(left, this.buffer.length));
      this.buffer = this.buffer.subarray(piece.length);
      left -= piece.length;
      yield piece;
    }
  }

  async skip(n: number): Promise<void> {
    for await (const _ of this.chunks(n));
  }
}

function text(block: Buffer, offset: number, length: number): string {
  const field = block.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString("utf8");
}

function octal(block: Buffer, offset: number, length: number, label: string): number {
  const first = block[offset] ?? 0;
  // Base-256 (GNU) numbers only appear for values that do not fit in octal: far past our limits.
  if (first & 0x80) throw new Error(`Unsupported ${label} in add-on archive`);
  const raw = text(block, offset, length).trim();
  if (raw === "") return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error(`Invalid ${label} in add-on archive`);
  const value = parseInt(raw, 8);
  if (!Number.isSafeInteger(value)) throw new Error(`Invalid ${label} in add-on archive`);
  return value;
}

function checksumOk(block: Buffer): boolean {
  const stored = octal(block, 148, 8, "header checksum");
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  return sum === stored;
}

/** Parses pax extended-header records (`<len> <key>=<value>\n`). */
export function parsePax(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space < 0) throw new Error("Malformed pax header");
    const length = Number(data.subarray(offset, space).toString("ascii"));
    if (!Number.isSafeInteger(length) || length <= space - offset || offset + length > data.length)
      throw new Error("Malformed pax header");
    const record = data.subarray(space + 1, offset + length);
    if (record[record.length - 1] !== 0x0a) throw new Error("Malformed pax header");
    const body = record.subarray(0, record.length - 1).toString("utf8");
    const eq = body.indexOf("=");
    if (eq <= 0) throw new Error("Malformed pax header");
    out.set(body.slice(0, eq), body.slice(eq + 1));
    offset += length;
  }
  return out;
}

/** Normalises an archive path, or throws when it is absolute, escaping or otherwise unsafe. */
export function safeArchivePath(raw: string): string {
  let name = raw;
  while (name.startsWith("./")) name = name.slice(2);
  name = name.replace(/\/+$/, "");
  if (
    !name ||
    name.startsWith("/") ||
    /^[A-Za-z]:/.test(name) ||
    /[\\\x00-\x1f\x7f]/.test(name) ||
    name.includes("//") ||
    name.split("/").some((part) => part === "" || part === "." || part === "..")
  )
    throw new Error(`Unsafe path in add-on archive: ${JSON.stringify(raw)}`);
  return name;
}

/**
 * Extracts `archive` (gzip-compressed tar) into the empty directory `destination`.
 * Returns the entries created, in archive order.
 */
export async function extractAddonArchive(
  archive: string,
  destination: string,
  limits: ExtractLimits,
): Promise<ExtractedEntry[]> {
  const root = resolve(destination);
  const maxEntries = limits.maxEntries ?? 20_000;
  const gunzip = createGunzip();
  const input = createReadStream(archive);
  input.on("error", (e) => gunzip.destroy(e));
  input.pipe(gunzip);
  const reader = new Reader(gunzip[Symbol.asyncIterator]() as AsyncIterator<Buffer>);
  const entries: ExtractedEntry[] = [];
  const seen = new Set<string>();
  let total = 0;
  let pending: { path?: string; size?: number } = {};
  try {
    for (;;) {
      const header = await reader.take(BLOCK);
      if (!header) throw new Error("Add-on archive ends without a tar trailer");
      if (header.every((byte) => byte === 0)) {
        // End of archive: a second zero block (or a clean end), then only zero padding.
        for (;;) {
          const rest = await reader.take(BLOCK);
          if (!rest) break;
          if (!rest.every((byte) => byte === 0)) throw new Error("Data after add-on archive trailer");
        }
        break;
      }
      if (!checksumOk(header)) throw new Error("Corrupt add-on archive header");
      const type = String.fromCharCode(header[156]!);
      const headerSize = octal(header, 124, 12, "entry size");
      const meta = type === "x" || type === "g" || type === "L";
      const size = meta ? headerSize : (pending.size ?? headerSize);
      const padded = Math.ceil(size / BLOCK) * BLOCK;

      if (meta) {
        if (size > MAX_PAX_BYTES) throw new Error("Oversized extended header in add-on archive");
        const data = padded ? await reader.take(padded) : Buffer.alloc(0);
        if (!data) throw new Error("Truncated add-on archive");
        const body = data.subarray(0, size);
        if (type === "x") {
          const pax = parsePax(body);
          const path = pax.get("path");
          const paxSize = pax.get("size");
          for (const key of pax.keys())
            if (key === "linkpath") throw new Error("Links are not allowed in add-on archives");
          if (paxSize !== undefined && !/^\d{1,15}$/.test(paxSize))
            throw new Error("Invalid pax size in add-on archive");
          pending = {
            ...pending,
            ...(path !== undefined ? { path } : {}),
            ...(paxSize !== undefined ? { size: Number(paxSize) } : {}),
          };
        } else if (type === "L") {
          pending = { ...pending, path: body.toString("utf8").replace(/\0+$/, "") };
        }
        // "g" (global pax) carries no path data we honour.
        continue;
      }

      const magic = text(header, 257, 6);
      const prefix = magic.startsWith("ustar") ? text(header, 345, 155) : "";
      const headerName = text(header, 0, 100);
      const rawName = pending.path ?? (prefix ? `${prefix}/${headerName}` : headerName);
      pending = {};
      const mode = octal(header, 100, 8, "mode");

      if (type !== "0" && type !== "\0" && type !== "5")
        throw new Error(
          `Unsupported entry type ${JSON.stringify(type)} in add-on archive (${JSON.stringify(rawName)}); only files and directories are allowed`,
        );
      if (entries.length >= maxEntries) throw new Error("Too many entries in add-on archive");
      const name = safeArchivePath(rawName);
      const key = name.normalize("NFC").toLowerCase();
      if (seen.has(key)) throw new Error(`Duplicate path in add-on archive: ${name}`);
      seen.add(key);
      const target = resolve(root, name);
      const rel = relative(root, target);
      if (!rel || rel.startsWith("..") || isAbsolute(rel))
        throw new Error(`Unsafe path in add-on archive: ${name}`);

      if (type === "5") {
        if (size !== 0) throw new Error("Directory entry with data in add-on archive");
        await mkdir(target, { recursive: true, mode: 0o755 });
        entries.push({ path: name, type: "directory", size: 0, mode: 0o755 });
        continue;
      }
      total += size;
      if (total > limits.maxBytes) throw new Error("Add-on archive exceeds its size limit");
      const fileMode = mode & 0o111 ? 0o755 : 0o644;
      await mkdir(join(target, ".."), { recursive: true, mode: 0o755 });
      const file = await open(target, "wx", fileMode);
      try {
        for await (const chunk of reader.chunks(size)) await file.write(chunk);
      } finally {
        await file.close();
      }
      await reader.skip(padded - size);
      entries.push({ path: name, type: "file", size, mode: fileMode });
    }
  } finally {
    input.destroy();
    gunzip.destroy();
  }
  return entries;
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}
