import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { extractAddonArchive, parsePax, safeArchivePath, sha256File } from "./mill-archive";
import { paxRecord, sha256, tar, tarGz, type TarEntry } from "./mill-test-support";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "fabmill-archive-"));
  roots.push(dir);
  return dir;
}

async function extract(archive: Buffer, maxBytes = 10_000_000) {
  const dir = await temp();
  const file = join(dir, "a.tar.gz");
  await writeFile(file, archive);
  const out = join(dir, "out");
  await mkdir(out);
  const entries = await extractAddonArchive(file, out, { maxBytes });
  return { dir, out, entries };
}

async function rejects(entries: TarEntry[] | Buffer, pattern: RegExp, maxBytes?: number) {
  const archive = Buffer.isBuffer(entries) ? entries : tarGz(entries);
  const dir = await temp();
  const file = join(dir, "a.tar.gz");
  await writeFile(file, archive);
  const out = join(dir, "out");
  await mkdir(out);
  await expect(extractAddonArchive(file, out, { maxBytes: maxBytes ?? 10_000_000 })).rejects.toThrow(pattern);
  // Nothing escaped the destination.
  expect((await readdir(dir)).sort()).toEqual(["a.tar.gz", "out"]);
}

describe("safeArchivePath", () => {
  test("accepts relative paths and strips ./ and trailing slashes", () => {
    expect(safeArchivePath("./examples/a.drl")).toBe("examples/a.drl");
    expect(safeArchivePath("examples/")).toBe("examples");
    expect(safeArchivePath("fab-mill")).toBe("fab-mill");
  });
  test.each(["../evil", "a/../../evil", "/etc/passwd", "C:/evil", "a\\b", "a//b", "a/./b", "", ".", "a\u0000b", "a\nb"])(
    "rejects %p",
    (name) => {
      expect(() => safeArchivePath(name)).toThrow(/Unsafe path/);
    },
  );
});

describe("parsePax", () => {
  test("parses records", () => {
    const pax = parsePax(Buffer.from(paxRecord("path", "long/name.txt") + paxRecord("mtime", "1.5")));
    expect(pax.get("path")).toBe("long/name.txt");
    expect(pax.get("mtime")).toBe("1.5");
  });
  test("rejects malformed records", () => {
    expect(() => parsePax(Buffer.from("99 path=x\n"))).toThrow(/Malformed/);
    expect(() => parsePax(Buffer.from("garbage"))).toThrow(/Malformed/);
  });
});

describe("extractAddonArchive", () => {
  test("extracts files and directories, keeping only the executable bit", async () => {
    const { out, entries } = await extract(
      tarGz([
        { name: "addon.json", data: "{}" },
        { name: "examples/", type: "5" },
        { name: "examples/a.drl", data: "M48" },
        { name: "fab-mill", data: "#!/bin/sh\n", mode: 0o4777 },
      ]),
    );
    expect(entries.map((e) => `${e.type}:${e.path}`)).toEqual([
      "file:addon.json",
      "directory:examples",
      "file:examples/a.drl",
      "file:fab-mill",
    ]);
    expect(await readFile(join(out, "examples/a.drl"), "utf8")).toBe("M48");
    if (process.platform !== "win32") {
      expect((await stat(join(out, "fab-mill"))).mode & 0o7777).toBe(0o755);
      expect((await stat(join(out, "addon.json"))).mode & 0o7777).toBe(0o644);
    }
  });

  test("honours pax and GNU long names that stay inside the destination", async () => {
    const long = `examples/${"x".repeat(120)}.gbr`;
    const { out } = await extract(
      tarGz([
        { name: "PaxHeader/one", type: "x", data: paxRecord("path", long) },
        { name: "short-name", data: "pax" },
        { name: "././@LongLink", type: "L", data: `examples/${"y".repeat(120)}.gbr\0` },
        { name: "short-two", data: "gnu" },
        { name: "pax_global_header", type: "g", data: paxRecord("comment", "ignored") },
      ]),
    );
    expect(await readFile(join(out, long), "utf8")).toBe("pax");
    expect(await readFile(join(out, `examples/${"y".repeat(120)}.gbr`), "utf8")).toBe("gnu");
    expect(await readdir(out)).toEqual(["examples"]);
  });

  test("streams large files and matches the source hash", async () => {
    const big = Buffer.alloc(3 * 1024 * 1024 + 17, 7);
    const { out } = await extract(tarGz([{ name: "fab-mill", data: big, mode: 0o755 }]));
    expect(await sha256File(join(out, "fab-mill"))).toBe(sha256(big));
  });

  test("accepts an archive made by the system tar", async () => {
    const dir = await temp();
    const src = join(dir, "src");
    await mkdir(join(src, "examples"), { recursive: true });
    await writeFile(join(src, "addon.json"), "{}");
    await writeFile(join(src, "examples", "b.drl"), "M30");
    const archive = join(dir, "sys.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", src, "addon.json", "examples"], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    const { out } = await extract(await readFile(archive));
    expect(await readFile(join(out, "examples", "b.drl"), "utf8")).toBe("M30");
  });

  test("rejects a system-tar archive containing a symlink", async () => {
    if (process.platform === "win32") return;
    const dir = await temp();
    const src = join(dir, "src");
    await mkdir(src);
    await symlink("/etc/passwd", join(src, "link"));
    const archive = join(dir, "sys.tar.gz");
    execFileSync("tar", ["-czf", archive, "-C", src, "link"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    await rejects(await readFile(archive), /only files and directories/);
  });

  test("rejects path traversal", async () => {
    await rejects([{ name: "../evil", data: "x" }], /Unsafe path/);
    await rejects([{ name: "examples/../../evil", data: "x" }], /Unsafe path/);
    await rejects([{ name: "/tmp/evil", data: "x" }], /Unsafe path/);
  });

  test("rejects traversal smuggled through pax or GNU long names", async () => {
    await rejects([{ name: "PaxHeader", type: "x", data: paxRecord("path", "../evil") }, { name: "ok", data: "x" }], /Unsafe path/);
    await rejects([{ name: "././@LongLink", type: "L", data: "../../evil\0" }, { name: "ok", data: "x" }], /Unsafe path/);
  });

  test("rejects symlinks, hard links, devices and FIFOs", async () => {
    await rejects([{ name: "link", type: "2", linkname: "/etc/passwd" }], /only files and directories/);
    await rejects([{ name: "hard", type: "1", linkname: "addon.json" }], /only files and directories/);
    await rejects([{ name: "dev", type: "3" }], /only files and directories/);
    await rejects([{ name: "fifo", type: "6" }], /only files and directories/);
    await rejects([{ name: "PaxHeader", type: "x", data: paxRecord("linkpath", "/etc") }, { name: "ok", data: "x" }], /Links are not allowed/);
  });

  test("rejects a file written through a symlinked directory planted by an earlier entry", async () => {
    // The symlink entry itself is refused, so a later entry can never write through it.
    await rejects([{ name: "examples", type: "2", linkname: "/tmp" }, { name: "examples/evil", data: "x" }], /only files and directories/);
  });

  test("rejects duplicates, including case-folded collisions", async () => {
    await rejects([{ name: "a", data: "1" }, { name: "a", data: "2" }], /Duplicate/);
    await rejects([{ name: "Fab-Mill", data: "1" }, { name: "fab-mill", data: "2" }], /Duplicate/);
  });

  test("enforces size and entry-count limits", async () => {
    await rejects([{ name: "big", data: Buffer.alloc(2048) }], /size limit/, 1024);
    const dir = await temp();
    const file = join(dir, "a.tar.gz");
    await writeFile(file, tarGz([{ name: "a", data: "1" }, { name: "b", data: "2" }, { name: "c", data: "3" }]));
    await mkdir(join(dir, "out"));
    await expect(extractAddonArchive(file, join(dir, "out"), { maxBytes: 100, maxEntries: 2 })).rejects.toThrow(/Too many entries/);
  });

  test("rejects corrupt headers, truncation, a missing trailer and trailing data", async () => {
    await rejects([{ name: "a", data: "1", badChecksum: true }], /Corrupt/);
    const whole = tar([{ name: "fab-mill", data: Buffer.alloc(4096, 1) }]);
    await rejects(gzipSync(whole.subarray(0, 512 + 1000)), /Truncated/);
    await rejects(tarGz([{ name: "a", data: "1" }], false), /without a tar trailer/);
    await rejects(gzipSync(Buffer.concat([tar([{ name: "a", data: "1" }]), Buffer.alloc(512, 9)])), /after add-on archive trailer/);
    await rejects(Buffer.from("not gzip at all"), /./);
  });

  test("never overwrites an existing file", async () => {
    const dir = await temp();
    const file = join(dir, "a.tar.gz");
    await writeFile(file, tarGz([{ name: "keep", data: "new" }]));
    const out = join(dir, "out");
    await mkdir(out);
    await writeFile(join(out, "keep"), "old");
    await expect(extractAddonArchive(file, out, { maxBytes: 100 })).rejects.toThrow();
    expect(await readFile(join(out, "keep"), "utf8")).toBe("old");
    expect((await lstat(join(out, "keep"))).isFile()).toBe(true);
  });
});
