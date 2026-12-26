import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const verifier = resolve(import.meta.dir, "../verify-installers.ts");

test("installer worker refuses a file outside the enumerated directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "installer-worker-"));
  try {
    const result = Bun.spawnSync(
      [process.execPath, verifier, dir, "--target", "bun-darwin-arm64", "--verify-one", "../outside.zip"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("unknown file");
    expect(existsSync(join(dir, "SHA256SUMS-bun-darwin-arm64.txt"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin")(
  "parallel Mac verifier rejects corrupt DMG and ZIP, and leaves no stale checksum manifest",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "installer-mac-corrupt-"));
    try {
      const manifest = join(dir, "SHA256SUMS-bun-darwin-arm64.txt");
      writeFileSync(join(dir, "bad.dmg"), "not a disk image");
      writeFileSync(join(dir, "bad.zip"), "not a zip archive");
      writeFileSync(manifest, "stale");
      const result = Bun.spawnSync(
        [process.execPath, verifier, dir, "--target", "bun-darwin-arm64"],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, FABDESK_VERIFY_MACOS_SERIAL: "0" },
        },
      );
      expect(result.exitCode).toBe(1);
      const output = result.stderr.toString();
      expect(output).toContain("hdiutil verify failed");
      expect(output).toContain("zip test failed");
      expect(output).toContain("bad.dmg: installer verification worker failed");
      expect(output).toContain("bad.zip: installer verification worker failed");
      expect(existsSync(manifest)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
