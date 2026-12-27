import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { crc32 } from "node:zlib";
import { isPng } from "./png";
import { photoReference } from "./photo-reference";

function readFile(path: string, limit: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > limit)
      throw Error("Expected nonempty regular file within size limit");
    const bytes = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used !== stat.size) throw Error("File size changed during read");
    return bytes.subarray(0, used);
  } finally {
    closeSync(fd);
  }
}

// Container checks only. Never inflate IDAT or compressed metadata.
function pngSize(bytes: Buffer) {
  if (!isPng(bytes)) throw Error("Expected PNG signature");
  let width = 0,
    height = 0,
    chunks = 0,
    dataBytes = 0;
  let seenData = false,
    endedData = false,
    palette = false;
  for (let pos = 8; pos + 12 <= bytes.length; ) {
    const length = bytes.readUInt32BE(pos);
    const end = pos + 12 + length;
    if (++chunks > 4096 || end > bytes.length) throw Error("Excessive or truncated PNG chunks");
    const type = bytes.toString("latin1", pos + 4, pos + 8);
    if (
      !/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) ||
      crc32(bytes.subarray(pos + 4, end - 4)) !== bytes.readUInt32BE(end - 4)
    )
      throw Error("Invalid PNG chunk type or CRC");
    if (chunks === 1 && type !== "IHDR") throw Error("Missing PNG header");
    const data = pos + 8;
    if (type === "IHDR") {
      if (
        chunks !== 1 ||
        length !== 13 ||
        bytes[data + 8] !== 8 ||
        (bytes[data + 9] !== 2 && bytes[data + 9] !== 6) ||
        bytes[data + 10] ||
        bytes[data + 11] ||
        bytes[data + 12]
      )
        throw Error("Expected non-interlaced 8-bit RGB or RGBA PNG");
      width = bytes.readUInt32BE(data);
      height = bytes.readUInt32BE(data + 4);
    } else if (type === "PLTE") {
      if (seenData || palette || !length || length > 768 || length % 3) throw Error("Invalid PNG palette");
      palette = true;
    } else if (type === "IDAT") {
      if (endedData) throw Error("Nonconsecutive PNG data");
      seenData = true;
      dataBytes += length;
    } else if (type === "IEND") {
      if (length || end !== bytes.length || !dataBytes) throw Error("Invalid PNG end or missing data");
      return { width, height };
    } else {
      if (/^[A-Z]/.test(type) || ["acTL", "fcTL", "fdAT"].includes(type)) throw Error("Unsupported PNG chunk");
      if (seenData) endedData = true;
    }
    pos = end;
  }
  throw Error("Missing PNG end");
}

export function readPhotoReference(photoPath: string, specPath: string) {
  const bytes = readFile(photoPath, 32 * 1024 * 1024);
  const size = pngSize(bytes);
  const json = new TextDecoder("utf-8", { fatal: true }).decode(readFile(specPath, 64 * 1024));
  let spec: unknown;
  try {
    spec = JSON.parse(json);
  } catch {
    throw Error("Malformed calibration JSON");
  }
  return {
    source: { ...size, sha256: createHash("sha256").update(bytes).digest("hex"), pixelsDecoded: false },
    ...photoReference(size, spec),
  };
}

if (import.meta.main) {
  try {
    const [photoPath, specPath, ...extra] = process.argv.slice(2);
    if (!photoPath || !specPath || extra.length) throw Error("Usage: photo-reference-cli.ts PHOTO.png SPEC.json");
    console.log(JSON.stringify(readPhotoReference(photoPath, specPath)));
  } catch (error) {
    console.log(JSON.stringify({ error: error instanceof Error ? error.message : "Photo reference failed" }));
    process.exitCode = 1;
  }
}
