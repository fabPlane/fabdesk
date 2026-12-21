import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureDesignRevisionFromDirectory } from "@fabdesk/board-diff";
import {
  reconcilePendingMutations,
  rollbackMutation,
  runMutationTransaction,
} from "../src/mutation-kernel";
import type { ProjectHandle } from "../src/registry";

function makeProject(dir: string, workspaceDir: string): ProjectHandle {
  return {
    id: "prj_test",
    name: "test",
    dir,
    workspaceDir,
    manifest: () =>
      ({
        schema: 1,
        id: "prj_test",
        name: "test",
        createdAt: "",
        updatedAt: "",
        board: {},
        allowedDrcWarnings: [],
      }) as never,
    updateManifest: async () => {
      throw new Error("not used");
    },
  };
}

const BASE_SCH = `(kicad_sch (version 20231120)
  (wire (pts (xy 0 0) (xy 10 0)) (uuid "w1"))
  (wire (pts (xy 0 1) (xy 10 1)) (uuid "w2"))
  (wire (pts (xy 0 2) (xy 10 2)) (uuid "w3"))
  (wire (pts (xy 0 3) (xy 10 3)) (uuid "w4"))
  (wire (pts (xy 0 4) (xy 10 4)) (uuid "w5"))
  (wire (pts (xy 0 5) (xy 10 5)) (uuid "w6"))
  (wire (pts (xy 0 6) (xy 10 6)) (uuid "w7"))
  (wire (pts (xy 0 7) (xy 10 7)) (uuid "w8"))
  (wire (pts (xy 0 8) (xy 10 8)) (uuid "w9"))
  (wire (pts (xy 0 9) (xy 10 9)) (uuid "w10"))
  (wire (pts (xy 0 10) (xy 10 10)) (uuid "w11"))
)`;

function appendTwoVmidLabels(sch: string): string {
  const idx = sch.lastIndexOf(")");
  return (
    sch.slice(0, idx) +
    `  (label "VMID" (at 15 20 0) (uuid "vmid-1"))\n  (label "VMID" (at 25 20 0) (uuid "vmid-2"))\n)`
  );
}

describe("Step 2B: Crash-safe MutationReceipt kernel", () => {
  test("VMID replay leaves 2 labels & 11 wires across repeated calls even after HEAD advances", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-mut-replay-"));
    try {
      const dir = join(root, "src");
      const ws = join(root, "ws");
      await Bun.write(join(dir, "board.kicad_sch"), BASE_SCH);
      const project = makeProject(dir, ws);
      const baseRev = await captureDesignRevisionFromDirectory(dir);
      let applyCalls = 0;

      const r1 = await runMutationTransaction({
        project,
        operation: "schematic_edit",
        normalizedArgs: { add: ["VMID", "VMID"] },
        expectedRevision: baseRev.revisionId,
        idempotencyKey: "req-vmid-1",
        apply: async () => {
          applyCalls++;
          const cur = await readFile(join(dir, "board.kicad_sch"), "utf8");
          await writeFile(join(dir, "board.kicad_sch"), appendTwoVmidLabels(cur));
          return { addedLabels: 2 };
        },
      });
      expect(applyCalls).toBe(1);
      expect(r1.replayed).toBe(false);
      expect(r1.verifiedDelta.nativeObjectsAdded).toBe(2);

      // Replay with same key returns original receipt without re-applying
      const r2 = await runMutationTransaction({
        project,
        operation: "schematic_edit",
        normalizedArgs: { add: ["VMID", "VMID"] },
        expectedRevision: baseRev.revisionId,
        idempotencyKey: "req-vmid-1",
        apply: async () => {
          applyCalls++;
          return { addedLabels: 2 };
        },
      });
      expect(applyCalls).toBe(1);
      expect(r2.replayed).toBe(true);
      expect(r2.resultRevision).toBe(r1.resultRevision);

      // Advance HEAD with another edit, then replay req-vmid-1 again: still succeeds and reports currentHead separately!
      await writeFile(
        join(dir, "board.kicad_sch"),
        (await readFile(join(dir, "board.kicad_sch"), "utf8")) + "\n; head-moved\n",
      );
      const r3 = await runMutationTransaction({
        project,
        operation: "schematic_edit",
        normalizedArgs: { add: ["VMID", "VMID"] },
        expectedRevision: baseRev.revisionId,
        idempotencyKey: "req-vmid-1",
        apply: async () => {
          applyCalls++;
          return { addedLabels: 2 };
        },
      });
      expect(applyCalls).toBe(1);
      expect(r3.replayed).toBe(true);
      expect(r3.resultRevision).toBe(r1.resultRevision);
      expect(r3.currentHead).not.toBe(r3.resultRevision);

      // Verify disk still has exactly 2 VMID labels and 11 wires
      const finalRev = await captureDesignRevisionFromDirectory(dir);
      const objs = finalRev.nativeObjects.byFile["board.kicad_sch"] ?? [];
      expect(objs.filter((o) => o.kind === "label" && o.name === "VMID").length).toBe(2);
      expect(objs.filter((o) => o.kind === "wire").length).toBe(11);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("simultaneous identical callers coalesce onto one execution; payload mismatch & stale base reject", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-mut-coalesce-"));
    try {
      const dir = join(root, "src");
      const ws = join(root, "ws");
      await Bun.write(join(dir, "board.kicad_sch"), BASE_SCH);
      const project = makeProject(dir, ws);
      let applyCalls = 0;

      const [a, b] = await Promise.all([
        runMutationTransaction({
          project,
          operation: "schematic_edit",
          normalizedArgs: { op: "same" },
          idempotencyKey: "req-simul",
          apply: async () => {
            applyCalls++;
            await Bun.sleep(20);
            const cur = await readFile(join(dir, "board.kicad_sch"), "utf8");
            await writeFile(join(dir, "board.kicad_sch"), appendTwoVmidLabels(cur));
            return { ok: true };
          },
        }),
        runMutationTransaction({
          project,
          operation: "schematic_edit",
          normalizedArgs: { op: "same" },
          idempotencyKey: "req-simul",
          apply: async () => {
            applyCalls++;
            return { ok: true };
          },
        }),
      ]);
      expect(applyCalls).toBe(1);
      expect(a.resultRevision).toBe(b.resultRevision);

      // Same key + different payload → reject
      await expect(
        runMutationTransaction({
          project,
          operation: "schematic_edit",
          normalizedArgs: { op: "DIFFERENT" },
          idempotencyKey: "req-simul",
          apply: async () => ({ ok: true }),
        }),
      ).rejects.toMatchObject({
        code: "precondition",
        data: { code: "idempotency_payload_mismatch" },
      });

      // New key + stale expectedRevision → reject
      await expect(
        runMutationTransaction({
          project,
          operation: "schematic_edit",
          normalizedArgs: { op: "new" },
          expectedRevision: "0000000000000000000000000000000000000000000000000000000000000000",
          idempotencyKey: "req-stale",
          apply: async () => ({ ok: true }),
        }),
      ).rejects.toMatchObject({ code: "precondition", data: { code: "stale_revision" } });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("crash between file write and receipt commit recovers without duplicating labels", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-mut-crash-"));
    try {
      const dir = join(root, "src");
      const ws = join(root, "ws");
      await Bun.write(join(dir, "board.kicad_sch"), BASE_SCH);
      const project = makeProject(dir, ws);

      // Simulate crash right after file write + staged journal, before receipt write
      await expect(
        runMutationTransaction({
          project,
          operation: "schematic_edit",
          normalizedArgs: { add: ["VMID", "VMID"] },
          idempotencyKey: "req-crash",
          onBeforeCommit: () => {
            throw new Error("SIMULATED_SIGKILL");
          },
          apply: async () => {
            const cur = await readFile(join(dir, "board.kicad_sch"), "utf8");
            await writeFile(join(dir, "board.kicad_sch"), appendTwoVmidLabels(cur));
            return { added: 2 };
          },
        }),
      ).rejects.toThrow("SIMULATED_SIGKILL");

      // On restart, reconcile detects staged candidate already landed and completes commit!
      const actions = await reconcilePendingMutations(dir, ws);
      expect(actions).toEqual([
        expect.objectContaining({ idempotencyKey: "req-crash", action: "completed_commit" }),
      ]);

      // Retrying the same idempotencyKey returns the recovered receipt and does NOT duplicate VMID!
      let replayApplyCalled = false;
      const replayed = await runMutationTransaction({
        project,
        operation: "schematic_edit",
        normalizedArgs: { add: ["VMID", "VMID"] },
        idempotencyKey: "req-crash",
        apply: async () => {
          replayApplyCalled = true;
          return { added: 2 };
        },
      });
      expect(replayApplyCalled).toBe(false);
      expect(replayed.replayed).toBe(true);

      const rev = await captureDesignRevisionFromDirectory(dir);
      const vmids = (rev.nativeObjects.byFile["board.kicad_sch"] ?? []).filter(
        (o) => o.kind === "label" && o.name === "VMID",
      );
      expect(vmids.length).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("failure after library registration rolls back sym-lib-table cleanly", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-mut-libfail-"));
    try {
      const dir = join(root, "src");
      const ws = join(root, "ws");
      await Bun.write(join(dir, "board.kicad_sch"), BASE_SCH);
      const project = makeProject(dir, ws);

      await expect(
        runMutationTransaction({
          project,
          operation: "schematic_edit",
          normalizedArgs: { registerLibraries: ["custom"] },
          idempotencyKey: "req-lib-fail",
          apply: async (_, markLibraryWrite) => {
            await writeFile(join(dir, "sym-lib-table"), '(sym_lib_table (lib (name "custom")))');
            await markLibraryWrite("sym-lib-table");
            throw new Error("schematic edit failed after lib registration");
          },
        }),
      ).rejects.toThrow("schematic edit failed after lib registration");

      // sym-lib-table did not exist before → removed cleanly on rollback
      expect(await Bun.file(join(dir, "sym-lib-table")).exists()).toBe(false);
      expect(await readFile(join(dir, "board.kicad_sch"), "utf8")).toBe(BASE_SCH);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("conflict-safe rollback restores exact bytes on unchanged base, but preserves external edits on conflict", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-mut-rollback-"));
    try {
      const dir = join(root, "src");
      const ws = join(root, "ws");
      await Bun.write(join(dir, "board.kicad_sch"), BASE_SCH);
      const project = makeProject(dir, ws);

      await runMutationTransaction({
        project,
        operation: "schematic_edit",
        normalizedArgs: { v: 1 },
        idempotencyKey: "req-rb-1",
        apply: async () => {
          const cur = await readFile(join(dir, "board.kicad_sch"), "utf8");
          await writeFile(join(dir, "board.kicad_sch"), appendTwoVmidLabels(cur));
          return { ok: true };
        },
      });

      // External competing edit occurs
      const externalContent =
        (await readFile(join(dir, "board.kicad_sch"), "utf8")) + "\n; user external edit\n";
      await writeFile(join(dir, "board.kicad_sch"), externalContent);

      // Rollback must refuse to clobber external edit
      await expect(rollbackMutation(dir, "req-rb-1", ws)).rejects.toMatchObject({
        code: "precondition",
        data: { code: "rollback_conflict", conflictingFiles: ["board.kicad_sch"] },
      });
      expect(await readFile(join(dir, "board.kicad_sch"), "utf8")).toBe(externalContent);

      // Clean rollback on an unchanged base succeeds and restores exact bytes
      await runMutationTransaction({
        project,
        operation: "schematic_edit",
        normalizedArgs: { v: 2 },
        idempotencyKey: "req-rb-2",
        apply: async () => {
          await writeFile(join(dir, "board.kicad_sch"), externalContent + "; v2\n");
          return { ok: true };
        },
      });
      const rb = await rollbackMutation(dir, "req-rb-2", ws);
      expect(rb.rolledBack).toBe(true);
      expect(await readFile(join(dir, "board.kicad_sch"), "utf8")).toBe(externalContent);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
