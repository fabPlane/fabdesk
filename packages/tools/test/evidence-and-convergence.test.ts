import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureDesignRevision } from "@fabdesk/board-diff";
import {
  computeDomainRevisions,
  lookupVerificationEvidence,
  recordVerificationEvidence,
} from "../src/verification-evidence";
import {
  evaluateConvergence,
  recordConvergenceAttempt,
} from "../src/convergence-ledger";

describe("Step 3: Progressive VerificationEvidence store", () => {
  test("Stage 1 exact match vs Stage 2 coarse domain reuse (ERC survives PCB-only edit, DRC invalidates)", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-ev-"));
    try {
      const dir = join(root, "src");
      const ws = join(root, "ws");
      const rev1 = captureDesignRevision({
        files: [
          { path: "board.kicad_sch", content: "(kicad_sch (version 20231120))" },
          { path: "board.kicad_pcb", content: "(kicad_pcb (version 20240108))" },
        ],
      });
      const rev2PcbOnly = captureDesignRevision({
        files: [
          { path: "board.kicad_sch", content: "(kicad_sch (version 20231120))" },
          { path: "board.kicad_pcb", content: "(kicad_pcb (version 20240108) ; routed)" },
        ],
      });

      const domains1 = computeDomainRevisions(rev1);
      await recordVerificationEvidence(
        dir,
        {
          schema: 1,
          checkId: "erc",
          checkVersion: "1",
          engineVersion: "9.0.0",
          options: { severity: "all" },
          waivers: [],
          revision: rev1.revisionId,
          domainRevisions: domains1,
          dependencyCoverage: ["schematic", "libraries"],
          artifactHashes: {},
          status: "passed",
          findings: { errors: 0, warnings: 0 },
          recordedAt: new Date().toISOString(),
        },
        ws,
      );
      await recordVerificationEvidence(
        dir,
        {
          schema: 1,
          checkId: "drc",
          checkVersion: "1",
          engineVersion: "9.0.0",
          options: { severity: "project" },
          waivers: [],
          revision: rev1.revisionId,
          domainRevisions: domains1,
          dependencyCoverage: ["pcb", "rules"],
          artifactHashes: {},
          status: "passed",
          findings: { errors: 0, unconnected: 0 },
          recordedAt: new Date().toISOString(),
        },
        ws,
      );

      // Strict release lookup (allowDomainReuse: false) rejects both on rev2
      const strictErc = await lookupVerificationEvidence({
        projectDir: dir,
        workspaceDir: ws,
        checkId: "erc",
        checkVersion: "1",
        engineVersion: "9.0.0",
        options: { severity: "all" },
        currentRevision: rev2PcbOnly,
        allowDomainReuse: false,
      });
      expect(strictErc.fresh).toBe(false);

      // Stage 2 coarse domain reuse: ERC stays fresh on PCB-only edit, preserving originalRevision!
      const domainErc = await lookupVerificationEvidence({
        projectDir: dir,
        workspaceDir: ws,
        checkId: "erc",
        checkVersion: "1",
        engineVersion: "9.0.0",
        options: { severity: "all" },
        currentRevision: rev2PcbOnly,
        allowDomainReuse: true,
      });
      expect(domainErc.fresh).toBe(true);
      if (domainErc.fresh) {
        expect(domainErc.reuseBasis).toBe("coarse_domain_match");
        expect(domainErc.originalRevision).toBe(rev1.revisionId);
        expect(domainErc.reusedForRevision).toBe(rev2PcbOnly.revisionId);
      }

      // DRC depends on `pcb` → invalidated immediately!
      const domainDrc = await lookupVerificationEvidence({
        projectDir: dir,
        workspaceDir: ws,
        checkId: "drc",
        checkVersion: "1",
        engineVersion: "9.0.0",
        options: { severity: "project" },
        currentRevision: rev2PcbOnly,
        allowDomainReuse: true,
      });
      expect(domainDrc.fresh).toBe(false);
      if (!domainDrc.fresh) {
        expect(domainDrc.reason).toBe("stale_domain");
        expect(domainDrc.staleDomains).toEqual(["pcb"]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Step 3: Separate cross-call convergence ledger", () => {
  test("triggers stop after 3 identical repeats, ignores infra/cancel errors, allows new strategies, resets on progress or geometry change", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-conv-"));
    try {
      const dir = join(root, "src");
      const ws = join(root, "ws");

      // 2 failures + 1 transient infra error + 1 cancellation → only 2 counted, no stop yet
      await recordConvergenceAttempt({
        projectDir: dir,
        workspaceDir: ws,
        geometryHash: "geom-1",
        strategyKey: "freerouting:default:seed=1",
        failureSignature: "open:SIG_A,SIG_B",
        outcome: "failed",
      });
      await recordConvergenceAttempt({
        projectDir: dir,
        workspaceDir: ws,
        geometryHash: "geom-1",
        strategyKey: "freerouting:default:seed=1",
        failureSignature: "open:SIG_A,SIG_B",
        outcome: "transient_infra_error",
      });
      await recordConvergenceAttempt({
        projectDir: dir,
        workspaceDir: ws,
        geometryHash: "geom-1",
        strategyKey: "freerouting:default:seed=1",
        failureSignature: "open:SIG_A,SIG_B",
        outcome: "cancelled",
      });
      const eval2 = await recordConvergenceAttempt({
        projectDir: dir,
        workspaceDir: ws,
        geometryHash: "geom-1",
        strategyKey: "freerouting:default:seed=1",
        failureSignature: "open:SIG_A,SIG_B",
        outcome: "failed",
      });
      expect(eval2.shouldStop).toBe(false);
      expect(eval2.consecutiveRepeats).toBe(2);

      // 3rd identical failure → triggers stop!
      const eval3 = await recordConvergenceAttempt({
        projectDir: dir,
        workspaceDir: ws,
        geometryHash: "geom-1",
        strategyKey: "freerouting:default:seed=1",
        failureSignature: "open:SIG_A,SIG_B",
        outcome: "failed",
      });
      expect(eval3.shouldStop).toBe(true);
      expect(eval3.consecutiveRepeats).toBe(3);

      // Deliberate NEW strategy on identical geometry is NOT blocked!
      const newStrategy = await recordConvergenceAttempt({
        projectDir: dir,
        workspaceDir: ws,
        geometryHash: "geom-1",
        strategyKey: "krt:high-effort:seed=2",
        failureSignature: "open:SIG_A,SIG_B",
        outcome: "failed",
      });
      expect(newStrategy.shouldStop).toBe(false);
      expect(newStrategy.consecutiveRepeats).toBe(1);

      // Geometry change resets immediately!
      const afterGeomChange = evaluateConvergence(
        [
          {
            geometryHash: "geom-1",
            strategyKey: "freerouting:default:seed=1",
            failureSignature: "open:SIG_A,SIG_B",
            outcome: "failed",
            recordedAt: new Date().toISOString(),
          },
          {
            geometryHash: "geom-1",
            strategyKey: "freerouting:default:seed=1",
            failureSignature: "open:SIG_A,SIG_B",
            outcome: "failed",
            recordedAt: new Date().toISOString(),
          },
          {
            geometryHash: "geom-1",
            strategyKey: "freerouting:default:seed=1",
            failureSignature: "open:SIG_A,SIG_B",
            outcome: "failed",
            recordedAt: new Date().toISOString(),
          },
        ],
        {
          geometryHash: "geom-2",
          strategyKey: "freerouting:default:seed=1",
          failureSignature: "open:SIG_A,SIG_B",
        },
      );
      expect(afterGeomChange.shouldStop).toBe(false);
      expect(afterGeomChange.consecutiveRepeats).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
