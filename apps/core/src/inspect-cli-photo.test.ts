import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodePng } from "../../../packages/board-art/src/png";

test("inspect maps a local photo without a project, credentials or file writes", () => {
  const cwd = mkdtempSync(join(tmpdir(), "inspect-photo-"));
  try {
    const flags = ["--photo", "photo.png", "--calibration", "spec.json"];
    const png = join(cwd, "photo.png");
    const spec = join(cwd, "spec.json");
    const data = new Uint8Array(32 * 32 * 4).fill(255);
    for (const i of [0, 20, 640]) data[i * 4] = 0;
    writeFileSync(png, encodePng({ width: 32, height: 32, data }));
    const calibration = {
      side: "back",
      mirrorX: true,
      toleranceMm: 0.01,
      landmarks: [
        { imagePx: [0, 0], boardMm: [15, 5] },
        { imagePx: [20, 0], boardMm: [5, 5] },
        { imagePx: [0, 20], boardMm: [15, 15] },
      ],
      imageQueries: [[8, 12]],
      boardQueries: [[11, 11]],
    };
    writeFileSync(spec, JSON.stringify(calibration));
    const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
    const sourceHash = hash(png);
    function run(args: string[], success = false) {
      const before = readdirSync(cwd).sort();
      const specHash = hash(spec);
      const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "main.ts"), "inspect", ...args], {
        cwd,
        env: { PATH: process.env.PATH },
      });
      expect(readdirSync(cwd).sort()).toEqual(before);
      expect(hash(png)).toBe(sourceHash);
      expect(hash(spec)).toBe(specHash);
      expect(p.exitCode).toBe(success ? 0 : 2);
      if (success) {
        expect(p.stderr.toString()).toBe("");
        return JSON.parse(p.stdout.toString());
      }
      expect(p.stdout.toString()).toBe("");
      expect(JSON.parse(p.stderr.toString()).error).toBeString();
    }

    const report = run(flags, true);
    expect(report.source.sha256).toBe(sourceHash);
    expect(report.side).toBe("back");
    expect(report.mirrorX).toBe(true);
    for (const pair of [report.imageToBoard[0], report.boardToImage[0]]) {
      expect(pair.imagePx[0]).toBeCloseTo(8, 10);
      expect(pair.imagePx[1]).toBeCloseTo(12, 10);
      expect(pair.boardMm[0]).toBeCloseTo(11, 10);
      expect(pair.boardMm[1]).toBeCloseTo(11, 10);
    }

    run(flags.slice(0, 2));
    run(flags.slice(2));
    for (const extra of [["--all"], ["--board", "x"], ["--net", "N"], ["--help"], flags.slice(0, 2)])
      run([...flags, ...extra]);
    writeFileSync(spec, JSON.stringify({ ...calibration, landmarks: Array(2).fill(calibration.landmarks[0]) }));
    run(flags);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);
