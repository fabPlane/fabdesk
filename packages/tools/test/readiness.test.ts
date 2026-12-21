import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateReadiness, evaluateSavedReadiness } from "../src/readiness";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("Step 2A: Pure readiness evaluator", () => {
  test("T6 fixture: 2 opens + 3 parity findings reports blocked and still lists missing ERC separately", () => {
    const pcbHash = sha("t6-pcb-v1");
    const schRev = sha("t6-sch-v1");
    const verdict = evaluateReadiness({
      currentRevision: {
        pcbSha256: pcbHash,
        schematicRevision: schRev,
        hasPcb: true,
        hasSchematic: true,
      },
      drc: {
        counts: { errors: 0, warnings: 0, unconnected: 2, parity: 3 },
        pcbSha256: pcbHash,
        schematicRevision: schRev,
        schematicParityChecked: true,
      },
      erc: null,
    });

    expect(verdict.verdict).toBe("blocked");
    expect(verdict.checks.drc).toBe("blocked");
    expect(verdict.checks.parity).toBe("blocked");
    expect(verdict.checks.erc).toBe("missing");
    expect(verdict.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ check: "drc", code: "unconnected_items", count: 2 }),
        expect.objectContaining({ check: "parity", code: "schematic_parity", count: 3 }),
      ]),
    );
    // Missing ERC is still reported separately even when DRC/parity block
    expect(verdict.missingOrStaleChecks).toEqual([
      expect.objectContaining({ check: "erc", status: "missing" }),
    ]);
  });

  test("E1 clean control passes on exact revision, then any PCB edit immediately invalidates the pass", () => {
    const pcbV1 = sha("e1-pcb-v1");
    const pcbV2 = sha("e1-pcb-v2");
    const schV1 = sha("e1-sch-v1");

    const pass = evaluateReadiness({
      currentRevision: {
        pcbSha256: pcbV1,
        schematicRevision: schV1,
        hasPcb: true,
        hasSchematic: true,
      },
      drc: {
        counts: { errors: 0, warnings: 0, unconnected: 0, parity: 0 },
        pcbSha256: pcbV1,
        schematicRevision: schV1,
        schematicParityChecked: true,
      },
      erc: {
        counts: { errors: 0, warnings: 0 },
        applicable: true,
        checkedRevision: schV1,
        revisionStable: true,
        hierarchyComplete: true,
        components: 12,
      },
    });
    expect(pass.verdict).toBe("passed");
    expect(pass.checks).toEqual({ drc: "passed", parity: "passed", erc: "passed" });
    expect(pass.blockers).toEqual([]);
    expect(pass.missingOrStaleChecks).toEqual([]);

    // Subsequent board edit invalidates the prior pass immediately
    const afterEdit = evaluateReadiness({
      currentRevision: {
        pcbSha256: pcbV2,
        schematicRevision: schV1,
        hasPcb: true,
        hasSchematic: true,
      },
      drc: {
        counts: { errors: 0, warnings: 0, unconnected: 0, parity: 0 },
        pcbSha256: pcbV1,
        schematicRevision: schV1,
        schematicParityChecked: true,
      },
      erc: {
        counts: { errors: 0, warnings: 0 },
        applicable: true,
        checkedRevision: schV1,
        revisionStable: true,
        hierarchyComplete: true,
        components: 12,
      },
    });
    expect(afterEdit.verdict).toBe("unverified");
    expect(afterEdit.checks.drc).toBe("stale");
    expect(afterEdit.checks.parity).toBe("stale");
    expect(
      afterEdit.missingOrStaleChecks.some((g) => g.check === "drc" && g.status === "stale"),
    ).toBe(true);
  });

  test("PCB-only board marks schematic parity and ERC inapplicable rather than passed", () => {
    const pcbHash = sha("pcb-only-v1");
    const verdict = evaluateReadiness({
      currentRevision: { pcbSha256: pcbHash, hasPcb: true, hasSchematic: false },
      drc: {
        counts: { errors: 0, warnings: 0, unconnected: 0 },
        pcbSha256: pcbHash,
        schematicParityChecked: false,
      },
      erc: null,
    });

    expect(verdict.verdict).toBe("passed");
    expect(verdict.checks.drc).toBe("passed");
    expect(verdict.checks.parity).toBe("inapplicable");
    expect(verdict.checks.erc).toBe("inapplicable");
    expect(verdict.inapplicableChecks.map((i) => i.check).sort()).toEqual(["erc", "parity"]);
  });

  test("evaluateSavedReadiness reads from external outputRoot without modifying sourceDir", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fabdesk-saved-readiness-"));
    try {
      const sourceDir = join(dir, "src");
      const outputRoot = join(dir, "workspace");
      const pcbContent = "(kicad_pcb (version 20240108))";
      await Bun.write(join(sourceDir, "board.kicad_pcb"), pcbContent);
      await Bun.write(
        join(outputRoot, "reports", "drc.json"),
        JSON.stringify({
          counts: { errors: 0, warnings: 0, unconnected: 0 },
          pcbRevision: { sha256: sha(pcbContent) },
        }),
      );

      const v1 = await evaluateSavedReadiness({ sourceDir, outputRoot });
      expect(v1.verdict).toBe("unverified"); // no measured dependency snapshot
      expect(v1.checks.parity).toBe("inapplicable");

      // Edit PCB on disk → stale immediately
      await writeFile(join(sourceDir, "board.kicad_pcb"), pcbContent + "\n; edited\n");
      const v2 = await evaluateSavedReadiness({ sourceDir, outputRoot });
      expect(v2.verdict).toBe("unverified");
      expect(v2.checks.drc).toBe("stale");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("saved verdict checks KiCad report keys, hierarchy bytes, rules and library tables", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fab-current-"));
  const { snapshotProjectDependencies } = await import("../src/project-dependencies");
  const { savedHierarchyRevision } = await import("../src/tools/project-status-evidence");
  try {
    const board = "(kicad_pcb (version 20240108))",
      sch = "(kicad_sch)";
    const sheets = ["board.kicad_sch", "child.kicad_sch"].map((nativePath) => ({
      nativePath,
      identity: nativePath,
      hierarchyPath: "/" + nativePath,
    }));
    await Bun.write(join(dir, "board.kicad_pcb"), board);
    for (const sheet of sheets) await Bun.write(join(dir, sheet.nativePath), sch);
    const hash = await savedHierarchyRevision(dir, sheets);
    const projectDependencies = await snapshotProjectDependencies(dir);
    const counts = { errors: 0, warnings: 0, unconnected: 0 };
    const drc = {
      counts,
      schematicParityChecked: true,
      schematicParity: [],
      pcbRevision: { sha256: sha(board) },
      schematicHierarchy: { aggregateRevision: hash },
      projectDependencies,
    };
    await Bun.write(
      join(dir, "reports/erc.json"),
      JSON.stringify({
        counts,
        projectDependencies,
        measurement: {
          revisionStable: true,
          applicability: true,
          checkedRevision: hash,
          hierarchy: { complete: true, counts: { components: 1 }, sheets },
        },
      }),
    );
    const check = () => evaluateSavedReadiness({ sourceDir: dir });
    await Bun.write(
      join(dir, "reports/drc.json"),
      JSON.stringify({ ...drc, schematicParity: [{ severity: "warning", signature: "conflict" }] }),
    );
    expect((await check()).verdict).toBe("blocked");
    await Bun.write(join(dir, "reports/drc.json"), JSON.stringify(drc));
    expect((await check()).verdict).toBe("passed");
    await Bun.write(join(dir, "child.kicad_sch"), sch + " ");
    expect((await check()).checks).toMatchObject({ erc: "stale", parity: "stale" });
    await Bun.write(join(dir, "child.kicad_sch"), sch);
    for (const file of ["board.kicad_dru", "sym-lib-table"]) {
      await Bun.write(join(dir, file), " ");
      expect((await check()).verdict).toBe("unverified");
      await rm(join(dir, file));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
