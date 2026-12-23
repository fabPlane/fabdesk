import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveBinary, resolveFirst, resolveWindowsShim } from "./detect";

/** Lays out what `npm install -g` leaves behind on Windows: a .cmd shim beside node_modules with the real exe. */
function npmShim(name: string): { shim: string; exe: string } {
  const dir = mkdtempSync(join(tmpdir(), "fabdesk-shim-"));
  const exe = join(dir, "node_modules", "@vendor", name, "bin", `${name}.exe`);
  mkdirSync(join(dir, "node_modules", "@vendor", name, "bin"), { recursive: true });
  writeFileSync(exe, "MZ");
  chmodSync(exe, 0o755);
  const shim = join(dir, `${name}.cmd`);
  writeFileSync(shim, `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\@vendor\\${name}\\bin\\${name}.exe"   %*\r\n`);
  return { shim, exe };
}

describe("npm .cmd shims on Windows", () => {
  test("resolveWindowsShim follows the shim to the executable it forwards to", () => {
    const { shim, exe } = npmShim("claude");
    expect(resolveWindowsShim(shim)).toBe(exe);
  });

  test("ignores non-shims and shims whose target is missing", () => {
    const { shim } = npmShim("codex");
    expect(resolveWindowsShim(shim.replace(/\.cmd$/, ".exe"))).toBeUndefined();
    writeFileSync(shim, '@ECHO off\r\n"%dp0%\\node_modules\\nowhere\\x.exe" %*\r\n');
    expect(resolveWindowsShim(shim)).toBeUndefined();
  });

  for (const hoisted of [false, true]) {
    test(`Codex resolves the ${hoisted ? "hoisted" : "nested"} native package even beside node.exe`, () => {
      const { shim } = npmShim("codex");
      const dir = dirname(shim);
      writeFileSync(shim, '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (SET "_prog=node")\r\n"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
      const node = join(dir, "node.exe");
      writeFileSync(node, "MZ");
      chmodSync(node, 0o755);
      expect(resolveWindowsShim(shim)).toBeUndefined();
      const modules = join(dir, "node_modules");
      const root = hoisted ? modules : join(modules, "@openai", "codex", "node_modules");
      const arm = process.arch === "arm64";
      const exe = join(root, "@openai", arm ? "codex-win32-arm64" : "codex-win32-x64",
        "vendor", arm ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc", hoisted ? "codex" : "bin", "codex.exe");
      mkdirSync(dirname(exe), { recursive: true });
      writeFileSync(exe, "MZ");
      chmodSync(exe, 0o755);
      expect(resolveWindowsShim(shim)).toBe(exe);
      if (process.platform === "win32") {
        expect(resolveBinary(shim)).toBe(exe);
        writeFileSync(join(dir, "codex"), "#!/bin/sh");
        const path = process.env["PATH"];
        try {
          process.env["PATH"] = join(dir, "empty");
          expect(resolveBinary("codex", [dir])).toBe(exe);
          process.env["PATH"] = dir;
          expect(resolveBinary("codex", [])).toBe(exe);
        } finally {
          if (path === undefined) delete process.env["PATH"];
          else process.env["PATH"] = path;
        }
      }
    });
  }

  test.if(process.platform === "win32")("resolveBinary and resolveFirst hand adapters the exe, never the .cmd", () => {
    const { shim, exe } = npmShim("grok");
    expect(resolveBinary(shim)).toBe(exe);
    expect(resolveFirst(["definitely-not-installed-xyz", shim])).toBe(exe);
  });
});
