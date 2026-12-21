import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareCamExports } from "../src/cam-reproducibility";

const GERBER_A = `%TF.CreationDate,2026-12-21T10:00:00+00:00*%
G04 Created on 2026-12-21 10:00:00*
%FSLAX46Y46*%
X1000000Y1000000D02*
X2000000Y1000000D01*
M02*`;

const GERBER_B_DIFF_TIME = `%TF.CreationDate,2026-12-21T11:22:33+00:00*%
G04 Created on 2026-12-21 11:22:33*
%FSLAX46Y46*%
X1000000Y1000000D02*
X2000000Y1000000D01*
M02*`;

const DRILL_A = `M48
; DRILL file {KiCad 9.0} date 2026-12-21 10:00:00
T1C0.300
%
T1
X10.000Y20.000
M30`;

const DRILL_B_DIFF_TIME = `M48
; DRILL file {KiCad 9.0} date 2026-12-21 11:22:33
T1C0.300
%
T1
X10.000Y20.000
M30`;

const CPL_A = `Designator,Mid X,Mid Y,Layer,Rotation\nR1,10.00,20.00,top,0\n`;

describe("Step 0: Manufacturing CAM reproducibility", () => {
  test("0 diff across identical runs with different timestamps, retaining raw hashes", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-cam-repro-"));
    try {
      const dirA = join(root, "runA");
      const dirB = join(root, "runB");
      await Bun.write(join(dirA, "board-F_Cu.gbr"), GERBER_A);
      await Bun.write(join(dirA, "board-PTH.drl"), DRILL_A);
      await Bun.write(join(dirA, "cpl.csv"), CPL_A);

      await Bun.write(join(dirB, "board-F_Cu.gbr"), GERBER_B_DIFF_TIME);
      await Bun.write(join(dirB, "board-PTH.drl"), DRILL_B_DIFF_TIME);
      await Bun.write(join(dirB, "cpl.csv"), CPL_A);

      const report = await compareCamExports({
        dirA,
        dirB,
        declaredArtifacts: ["board-F_Cu.gbr", "board-PTH.drl", "cpl.csv"],
      });
      expect(report.reproducible).toBe(true);
      expect(report.diffs).toEqual([]);
      // Raw hashes differ due to timestamps, normalized hashes match!
      expect(report.runA["board-F_Cu.gbr"]!.rawSha256).not.toBe(report.runB["board-F_Cu.gbr"]!.rawSha256);
      expect(report.runA["board-F_Cu.gbr"]!.normalizedSha256).toBe(report.runB["board-F_Cu.gbr"]!.normalizedSha256);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("changed drill coordinate, omitted layer, and mirrored placement all fail reproducibility", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-cam-fail-"));
    try {
      const dirA = join(root, "runA");
      const dirB = join(root, "runB");
      await Bun.write(join(dirA, "board-F_Cu.gbr"), GERBER_A);
      await Bun.write(join(dirA, "board-B_Cu.gbr"), GERBER_A);
      await Bun.write(join(dirA, "board-PTH.drl"), DRILL_A);
      await Bun.write(join(dirA, "cpl.csv"), CPL_A);

      // Run B: omitted B_Cu layer, shifted drill coordinate (10.000 -> 10.500), mirrored placement (top -> bottom)
      await Bun.write(join(dirB, "board-F_Cu.gbr"), GERBER_B_DIFF_TIME);
      await Bun.write(join(dirB, "board-PTH.drl"), DRILL_B_DIFF_TIME.replace("X10.000", "X10.500"));
      await Bun.write(join(dirB, "cpl.csv"), CPL_A.replace(",top,", ",bottom,"));

      const report = await compareCamExports({
        dirA,
        dirB,
        declaredArtifacts: ["board-F_Cu.gbr", "board-B_Cu.gbr", "board-PTH.drl", "cpl.csv"],
      });
      expect(report.reproducible).toBe(false);
      expect(report.missingInRunB).toEqual(["board-B_Cu.gbr"]);
      expect(report.diffs.map((d) => `${d.path}:${d.reason}`).sort()).toEqual([
        "board-B_Cu.gbr:missing_in_b",
        "board-PTH.drl:content_diff",
        "cpl.csv:content_diff",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
