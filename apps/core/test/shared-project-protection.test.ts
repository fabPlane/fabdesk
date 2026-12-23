import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod/v4";
import { captureDesignRevisionFromDirectory } from "@fabdesk/board-diff";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { CoreEvent } from "@fabdesk/protocol";
import {
  assertNoExternalKicadLocks,
  clearInterruptedDurableJob,
  createV2Registry,
  defineTool,
  inspectExternalKicadLocks,
  inspectProjectWriterLock,
  isOwnedStagingDir,
  listInterruptedDurableJobs,
  makeContext,
  reconcilePendingMutations,
  resolveCanonicalLockDir,
  resolveExternalWorkspaceDir,
  rollbackMutation,
  runDurable,
  runMutationTransaction,
  ToolError,
  withMutationReceipt,
  withProjectWriterLock,
  type CoreServices,
  type ProjectHandle,
} from "@fabdesk/tools";
import { EventBus } from "../src/bus";
import { resolveConfig } from "../src/config";
import { createContextFactory } from "../src/context";
import { Store } from "../src/db";
import { FpPcbSessions, NativeRevisionConflict } from "../src/fp-pcb-session";
import { forwardRequests } from "../src/mcp-stdio";
import { ProjectStore } from "../src/projects";
import { serve } from "../src/serve";
import { createServices } from "../src/services";

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function seedManagedProject(dir: string, id: string, name: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const now = new Date().toISOString();
  await writeFile(
    join(dir, "fabdesk.json"),
    JSON.stringify({ schema: 1, id, name, createdAt: now, updatedAt: now, board: {} }, null, 2),
  );
  await writeFile(
    join(dir, "board.kicad_pro"),
    JSON.stringify({ meta: { filename: "board.kicad_pro" } }),
  );
  await writeFile(
    join(dir, "board.kicad_sch"),
    '(kicad_sch (version 20231120) (generator "test"))\n',
  );
  await writeFile(
    join(dir, "board.kicad_pcb"),
    '(kicad_pcb (version 20240108) (generator "test") (layers (0 "F.Cu" signal) (31 "B.Cu" signal)))\n',
  );
}

function makeFakeProjectHandle(dir: string, id = "prj_test", name = "Test Board"): ProjectHandle {
  const now = new Date().toISOString();
  const manifest = { schema: 1 as const, id, name, createdAt: now, updatedAt: now, board: {} };
  return {
    id,
    name,
    dir,
    manifest: () => manifest,
    updateManifest: async () => manifest,
  };
}

function runGit(cwd: string, args: string[]): void {
  const res = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
  }
}

describe("PR 7: Shared desktop and headless project protection", () => {
  test("rejects conflicting main/worktree targets unless explicitly selected", async () => {
    const root = await makeTempDir("fabdesk-pr7-worktree-");
    const mainDir = join(root, "main-board");
    const wtDir = join(root, "wt-board");
    await seedManagedProject(mainDir, "prj_shared_wt", "Shared Board");

    runGit(mainDir, ["init"]);
    runGit(mainDir, ["add", "."]);
    runGit(mainDir, ["commit", "-m", "init"]);
    runGit(mainDir, ["worktree", "add", "-b", "feature-wt", wtDir]);

    const store = Store.open(join(root, "core.sqlite"));
    const bus = new EventBus();
    const projects = new ProjectStore(store.projects, join(root, "projects"), (e) => bus.emit(e), {
      watch: false,
    });
    await projects.init();
    const now = new Date().toISOString();
    store.projects.upsert({
      id: "prj_shared_wt",
      name: "Shared Board",
      slug: "shared-board",
      path: mainDir,
      createdAt: now,
      updatedAt: now,
    });

    const writeDef = defineTool({
      name: "test_write",
      toolset: "core",
      title: "Test Write",
      description: "Mutating test tool",
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      handler: async () => ({ text: "ok" }),
    });
    const readDef = defineTool({
      name: "test_read",
      toolset: "core",
      title: "Test Read",
      description: "Read-only test tool",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      handler: async () => ({ text: "ok" }),
    });

    const ctxFactory = createContextFactory({
      services: { principal: () => null } as unknown as CoreServices,
      projects,
      tokens: null,
    });

    // 1. Session bound to main checkout refuses write redirected to linked worktree
    await expect(
      ctxFactory({
        def: writeDef,
        projectRef: wtDir,
        boundProjectDir: mainDir,
        signal: new AbortController().signal,
        progress: () => {},
      }),
    ).rejects.toMatchObject({
      code: "precondition",
      data: { code: "project_worktree_conflict" },
    });

    // 2. Non-explicit ID selector while cwd is in sibling worktree refuses ambiguous write
    await expect(
      ctxFactory({
        def: writeDef,
        projectRef: "prj_shared_wt",
        cwd: wtDir,
        signal: new AbortController().signal,
        progress: () => {},
      }),
    ).rejects.toMatchObject({
      code: "precondition",
      data: { code: "project_worktree_conflict" },
    });

    // 3. Explicit absolute path to linked worktree in an unbound session succeeds
    const explicitCtx = await ctxFactory({
      def: writeDef,
      projectRef: wtDir,
      cwd: wtDir,
      signal: new AbortController().signal,
      progress: () => {},
    });
    expect(await realpath(explicitCtx.requireProject().dir)).toBe(await realpath(wtDir));

    // 4. Read-only inspection is never blocked by worktree binding
    const readCtx = await ctxFactory({
      def: readDef,
      projectRef: wtDir,
      boundProjectDir: mainDir,
      signal: new AbortController().signal,
      progress: () => {},
    });
    expect(await realpath(readCtx.requireProject().dir)).toBe(await realpath(wtDir));

    store.close();
  });

  test("single-writer lock blocks competing cross-process writer while preserving reads and independent boards", async () => {
    const root = await makeTempDir("fabdesk-pr7-lock-");
    const boardA = join(root, "board-a");
    const boardB = join(root, "board-b");
    await seedManagedProject(boardA, "prj_a", "Board A");
    await seedManagedProject(boardB, "prj_b", "Board B");

    const canonicalA = await realpath(boardA);
    const lockDir = resolveCanonicalLockDir(canonicalA);

    // Spawn a separate OS process with DIFFERENT TMPDIR and FABDESK_HOME holding writer.sqlite BEGIN IMMEDIATE
    const otherTmp = await makeTempDir("fabdesk-pr7-other-tmp-");
    const otherHome = await makeTempDir("fabdesk-pr7-other-home-");
    const holderScriptPath = join(root, "hold-lock.ts");
    await writeFile(
      holderScriptPath,
      `
      import { mkdir, writeFile } from "node:fs/promises";
      import { join } from "node:path";
      import { Database } from "bun:sqlite";
      const lockDir = process.argv[2]!;
      const canonical = process.argv[3]!;
      await mkdir(lockDir, { recursive: true });
      const db = new Database(join(lockDir, "writer.sqlite"));
      db.run("PRAGMA busy_timeout=0");
      db.run("BEGIN IMMEDIATE");
      await writeFile(join(lockDir, "writer.owner.json"), JSON.stringify({
        pid: process.pid,
        runtimeId: "rt_standalone_holder",
        runtimeMode: "standalone",
        sessionId: "sess_holder",
        projectId: "prj_a",
        canonicalProjectDir: canonical,
        board: "board.kicad_pcb",
        operation: "board_route",
        startedAt: new Date().toISOString(),
      }));
      process.stdout.write("LOCKED\\n");
      // Keep the connection reachable: once collected, its finalizer closes it and drops the lock.
      setInterval(() => db.filename, 10_000);
    `,
    );
    const holder = Bun.spawn([process.execPath, holderScriptPath, lockDir, canonicalA], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, TMPDIR: otherTmp, FABDESK_HOME: otherHome },
    });

    try {
      const reader = holder.stdout.getReader();
      let out = "";
      while (!out.includes("LOCKED")) {
        const { value, done } = await reader.read();
        if (done) break;
        out += new TextDecoder().decode(value);
      }
      reader.releaseLock();
      expect(out).toContain("LOCKED");

      // 1. Read-only inspection sees the active writer owner metadata
      const lockState = await inspectProjectWriterLock(boardA);
      expect(lockState.locked).toBe(true);
      expect(lockState.owner?.pid).toBe(holder.pid);
      expect(lockState.owner?.runtimeMode).toBe("standalone");
      expect(lockState.owner?.operation).toBe("board_route");

      // 2. Normal read-only revision snapshot on boardA succeeds while locked
      const revA = await captureDesignRevisionFromDirectory(boardA);
      expect(revA.revisionId.length).toBeGreaterThan(10);

      // 3. Competing writer on boardA is rejected with structured writer_lock_held
      const projA = makeFakeProjectHandle(boardA, "prj_a", "Board A");
      await expect(
        runMutationTransaction({
          project: projA,
          operation: "pcb_place",
          board: "board.kicad_pcb",
          ownerSessionId: "sess_desktop",
          ownerRuntimeId: "rt_desktop",
          ownerRuntimeMode: "daemon",
          normalizedArgs: { ref: "R1" },
          apply: async () => "should-not-run",
        }),
      ).rejects.toMatchObject({
        code: "precondition",
        data: {
          code: "writer_lock_held",
          retryable: true,
          owner: { pid: holder.pid, runtimeMode: "standalone", operation: "board_route" },
        },
      });

      // 4. Independent boardB writes cleanly while boardA is locked!
      const projB = makeFakeProjectHandle(boardB, "prj_b", "Board B");
      const receiptB = await runMutationTransaction({
        project: projB,
        operation: "pcb_place",
        board: "board.kicad_pcb",
        ownerSessionId: "sess_b",
        ownerRuntimeId: "rt_desktop",
        ownerRuntimeMode: "daemon",
        normalizedArgs: { ref: "C1" },
        apply: async () => {
          await writeFile(
            join(boardB, "board.kicad_pcb"),
            '(kicad_pcb (version 20240108) (generator "updated-b") (layers (0 "F.Cu" signal)))\n',
          );
          return { moved: "C1" };
        },
      });
      expect(receiptB.projectId).toBe("prj_b");
      expect(receiptB.board).toBe("board.kicad_pcb");
      expect(receiptB.ownerSessionId).toBe("sess_b");
      expect(receiptB.ownerRuntimeId).toBe("rt_desktop");
      expect(receiptB.resultRevision).not.toBe(receiptB.baseRevision);
    } finally {
      holder.kill("SIGKILL");
      await holder.exited;
    }

    // 5. After SIGKILL of the holder, SQLite auto-releases the OS lock so a new writer can proceed!
    const projA = makeFakeProjectHandle(boardA, "prj_a", "Board A");
    const recoveredReceipt = await runMutationTransaction({
      project: projA,
      operation: "pcb_place",
      board: "board.kicad_pcb",
      normalizedArgs: { ref: "R1" },
      apply: async () => ({ ok: true }),
    });
    expect(recoveredReceipt.projectId).toBe("prj_a");
  });

  test("two concurrent clients on one board serialize without silently overwriting newer revision", async () => {
    const root = await makeTempDir("fabdesk-pr7-concurrent-");
    const boardDir = join(root, "board");
    await seedManagedProject(boardDir, "prj_conc", "Concurrent Board");
    const proj = makeFakeProjectHandle(boardDir, "prj_conc", "Concurrent Board");
    const baseRev = (await captureDesignRevisionFromDirectory(boardDir)).revisionId;

    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let allowFirstFinish!: () => void;
    const firstGate = new Promise<void>((r) => {
      allowFirstFinish = r;
    });

    const p1 = runMutationTransaction({
      project: proj,
      operation: "pcb_place",
      board: "board.kicad_pcb",
      ownerSessionId: "client_1",
      expectedRevision: baseRev,
      normalizedArgs: { client: 1 },
      apply: async () => {
        releaseFirst();
        await firstGate;
        await writeFile(
          join(boardDir, "board.kicad_pcb"),
          '(kicad_pcb (version 20240108) (generator "client-1") (layers (0 "F.Cu" signal)))\n',
        );
        return "c1";
      },
    });

    await firstEntered;

    // Client 2 starts concurrently with the same baseRevision
    const p2 = runMutationTransaction({
      project: proj,
      operation: "pcb_place",
      board: "board.kicad_pcb",
      ownerSessionId: "client_2",
      expectedRevision: baseRev,
      normalizedArgs: { client: 2 },
      apply: async () => {
        await writeFile(
          join(boardDir, "board.kicad_pcb"),
          '(kicad_pcb (version 20240108) (generator "client-2") (layers (0 "F.Cu" signal)))\n',
        );
        return "c2";
      },
    });

    allowFirstFinish();
    const r1 = await p1;
    expect(r1.result).toBe("c1");
    await expect(p2).rejects.toMatchObject({
      code: "precondition",
      data: {
        code: "stale_revision",
        expectedRevision: baseRev,
        currentRevision: r1.resultRevision,
      },
    });

    // Verify client 1's newer revision was preserved intact
    expect(await readFile(join(boardDir, "board.kicad_pcb"), "utf8")).toContain("client-1");
  });

  test("desktop opening while a headless standalone job runs preserves the live job and delivers same-core events", async () => {
    const home = await makeTempDir("fabdesk-pr7-home-");
    const dbPath = resolveConfig({ dataDir: home }).dbPath;

    const preStore = Store.open(dbPath);
    preStore.jobs.insert({ id: "job_headless_active", kind: "board_route", projectId: "prj_1" });
    preStore.jobs.update("job_headless_active", {
      status: "running",
      startedAt: new Date().toISOString(),
    });
    preStore.close();

    // 2. Desktop daemon opens while headless standalone job is running
    const daemon = await serve({
      dataDir: home,
      port: 0,
      localAuth: true,
      quiet: true,
      noHandshake: true,
      watchProjects: false,
      services: ({ projects, bus, store, auth }) =>
        ({
          runtimeId: "rt_desktop",
          runtimeMode: "daemon",
          projects,
          bus,
          routeRuns: store.routeRuns,
          principal: () => auth.principal(),
          design: { status: async () => ({ url: "", ok: false }), build: async () => ({}) },
          kicad: { resolveCli: async () => null },
          dispose: async () => {},
        }) as unknown as CoreServices,
    });

    try {
      // Live headless job MUST still be running (not marked failed by failStale!)
      const activeJob = daemon.store.jobs.get("job_headless_active");
      expect(activeJob?.status).toBe("running");

      // Live bus receives job.* and project.changed events from runDurable + withMutationReceipt
      const events: CoreEvent[] = [];
      daemon.bus.subscribe(["job.*", "project.changed"], (batch) => {
        for (const ev of batch) events.push(ev.event);
      });

      const boardDir = join(home, "live-board");
      await seedManagedProject(boardDir, "prj_live", "Live Board");
      const proj = makeFakeProjectHandle(boardDir, "prj_live", "Live Board");

      const wrappedWrite = withMutationReceipt(
        defineTool({
          name: "pcb_place",
          toolset: "core",
          title: "Place",
          description: "Place",
          inputSchema: { ref: z.string() },
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
          longRunning: true,
          handler: async ({ ref }, ctx) => {
            ctx.progress(0.5, `placing ${ref}`);
            await writeFile(
              join(ctx.requireProject().dir, "board.kicad_pcb"),
              `(kicad_pcb (version 20240108) (generator "placed-${ref}") (layers (0 "F.Cu" signal)))\n`,
            );
            return { text: `placed ${ref}`, json: { ref } };
          },
        }),
      );

      const ctx = makeContext({
        project: proj,
        services: {
          runtimeId: "rt_desktop",
          runtimeMode: "daemon",
          bus: daemon.bus,
          principal: () => null,
          design: { unsavedDocuments: async () => [] },
        } as unknown as CoreServices,
      });

      await wrappedWrite.handler({ ref: "U1" }, ctx);
      expect(events.some((e) => e.topic === "job.started" && e.kind === "pcb_place")).toBe(true);
      expect(events.some((e) => e.topic === "job.progress" && e.note === "placing U1")).toBe(true);
      expect(events.some((e) => e.topic === "job.done")).toBe(true);
      expect(
        events.some(
          (e) =>
            e.topic === "project.changed" &&
            e.projectId === "prj_live" &&
            e.paths.includes("board.kicad_pcb"),
        ),
      ).toBe(true);
    } finally {
      await daemon.close();
    }
  });

  test("refuses saved-file mutation when live KiCad session has unsaved edits", async () => {
    const root = await makeTempDir("fabdesk-pr7-unsaved-");
    const boardDir = join(root, "board");
    await seedManagedProject(boardDir, "prj_unsaved", "Unsaved Board");
    const proj = makeFakeProjectHandle(boardDir, "prj_unsaved", "Unsaved Board");
    const beforeText = await readFile(join(boardDir, "board.kicad_pcb"), "utf8");

    const wrappedWrite = withMutationReceipt(
      defineTool({
        name: "pcb_place",
        toolset: "core",
        title: "Place",
        description: "Place",
        inputSchema: { ref: z.string() },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        handler: async () => {
          await writeFile(join(boardDir, "board.kicad_pcb"), "OVERWRITTEN");
          return { text: "ok" };
        },
      }),
    );

    const ctx = makeContext({
      project: proj,
      services: {
        runtimeId: "rt_test",
        runtimeMode: "daemon",
        principal: () => null,
        design: { unsavedDocuments: async () => ["board.kicad_pcb"] },
      } as unknown as CoreServices,
    });

    await expect(wrappedWrite.handler({ ref: "R1" }, ctx)).rejects.toMatchObject({
      code: "precondition",
      data: { code: "live_unsaved_edits", unsavedDocuments: ["board.kicad_pcb"] },
    });
    expect(await readFile(join(boardDir, "board.kicad_pcb"), "utf8")).toBe(beforeText);
  });

  test("reports interrupted session and job ID without replaying when daemon disconnects mid-write", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const downstream = new Server(
      { name: "fabdesk-proxy-test", version: "0.0.1" },
      { capabilities: { tools: {} } },
    );

    let callCount = 0;
    const fakeUpstream = {
      request: async (
        _req: unknown,
        _schema: unknown,
        opts: { onprogress?: (p: { progress: number; message?: string }) => void },
      ) => {
        callCount++;
        opts.onprogress?.({ progress: 0.25, message: "running bj-abc123-xy9z" });
        throw new Error("Connection closed: ECONNRESET");
      },
    } as unknown as Client;

    forwardRequests(downstream, async () => fakeUpstream, {
      projectDir: join(tmpdir(), "demo-board"),
      sessionId: () => "sess_daemon_42",
    });

    const host = new Client({ name: "test-host", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([downstream.connect(serverTransport), host.connect(clientTransport)]);

    const result = await host.callTool({
      name: "pcb_place",
      arguments: { ref: "R1" },
    });

    expect(callCount).toBe(1); // Never replayed!
    expect(result.isError).toBe(true);
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({
      code: "daemon_disconnected",
      interrupted: true,
      replayed: false,
      secondWriterStarted: false,
      tool: "pcb_place",
      sessionId: "sess_daemon_42",
      jobId: "bj-abc123-xy9z",
    });

    await host.close();
    await downstream.close();
  });

  test("surfaces interrupted durable jobs after restart and reconciles staged mutations before retry", async () => {
    const root = await makeTempDir("fabdesk-pr7-recovery-");
    const boardDir = join(root, "board");
    await seedManagedProject(boardDir, "prj_rec", "Recovery Board");
    const proj = makeFakeProjectHandle(boardDir, "prj_rec", "Recovery Board");

    // 1. Simulate a crashed mutation that wrote files + staged journal, then died before receipt commit
    await expect(
      runMutationTransaction({
        project: proj,
        operation: "pcb_place",
        board: "board.kicad_pcb",
        idempotencyKey: "key-crash-1",
        normalizedArgs: { ref: "R1" },
        apply: async () => {
          await writeFile(
            join(boardDir, "board.kicad_pcb"),
            '(kicad_pcb (version 20240108) (generator "landed-before-crash") (layers (0 "F.Cu" signal)))\n',
          );
          return { moved: "R1" };
        },
        onBeforeCommit: () => {
          throw new Error("simulated SIGKILL before receipt write");
        },
      }),
    ).rejects.toThrow("simulated SIGKILL");

    // 2. Simulate an interrupted durable job ledger entry left by a dead PID
    const canonical = await realpath(boardDir);
    const ws = resolveExternalWorkspaceDir(canonical);
    const ledgerDir = join(ws, "durable-jobs");
    await mkdir(ledgerDir, { recursive: true });
    await writeFile(
      join(ledgerDir, "bj-dead-0001.json"),
      JSON.stringify({
        schema: 1,
        jobId: "bj-dead-0001",
        tool: "pcb_place",
        projectId: "prj_rec",
        canonicalProjectDir: canonical,
        pid: 999_999_999,
        runtimeId: "rt_crashed",
        sessionId: "sess_crashed",
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        endedAt: null,
        state: "running",
        lastNotes: ["placing R1"],
      }),
    );

    // 3. After restart, job_control(list) surfaces the interrupted job AND reconciles the staged mutation!
    const jobControl = createV2Registry().get("job_control")!;
    const ctx = makeContext({
      project: proj,
      services: { principal: () => null } as unknown as CoreServices,
    });
    const listOut = await jobControl.handler({ action: "list", waitSeconds: 10 }, ctx);
    const listJson = listOut.json as {
      interrupted?: Array<{ jobId: string; state: string }>;
      reconciledMutations?: Array<{ idempotencyKey: string; action: string }>;
    };
    expect(
      listJson.interrupted?.some((j) => j.jobId === "bj-dead-0001" && j.state === "interrupted"),
    ).toBe(true);
    expect(
      listJson.reconciledMutations?.some(
        (m) => m.idempotencyKey === "key-crash-1" && m.action === "completed_commit",
      ),
    ).toBe(true);

    // 4. job_control(status, jobId) returns structured interrupted state instead of failing with unknown job
    const statusOut = await jobControl.handler(
      { action: "status", jobId: "bj-dead-0001", waitSeconds: 10 },
      ctx,
    );
    expect(statusOut.json as { state: string; jobId: string }).toMatchObject({
      jobId: "bj-dead-0001",
      state: "interrupted",
    });

    // 5. Re-reconciling is idempotent and clearing removes the interrupted record
    expect(await reconcilePendingMutations(boardDir)).toEqual([]);
    expect(await clearInterruptedDurableJob(boardDir, "bj-dead-0001")).toBe(true);
    expect(await listInterruptedDurableJobs(boardDir)).toEqual([]);
  });

  test("blocks saved-file mutations on active, stale, ambiguous, and unreadable external KiCad locks without deleting them", async () => {
    const root = await makeTempDir("fabdesk-pr7-kicad-locks-");
    const boardDir = join(root, "board");
    await seedManagedProject(boardDir, "prj_klck", "KiCad Lock Board");
    const proj = makeFakeProjectHandle(boardDir, "prj_klck", "KiCad Lock Board");
    const beforeBoard = await readFile(join(boardDir, "board.kicad_pcb"), "utf8");

    const cases: Array<{
      name: string;
      filename: string;
      setup: (p: string) => Promise<void>;
      expectedState: "active" | "stale" | "ambiguous" | "unreadable";
    }> = [
      {
        name: "active",
        filename: "~board.kicad_pcb.lck",
        setup: (p) => writeFile(p, `${process.pid}\n`),
        expectedState: "active",
      },
      {
        name: "stale",
        filename: "~board.kicad_pro.lck",
        setup: (p) => writeFile(p, "999999999\n"),
        expectedState: "stale",
      },
      {
        name: "ambiguous",
        filename: "~board.kicad_sch.lck",
        setup: (p) => writeFile(p, "not-a-pid\n"),
        expectedState: "ambiguous",
      },
      {
        name: "unreadable-symlink",
        filename: "~board.kicad_pcb.lck",
        setup: (p) => symlink(join(boardDir, "board.kicad_pcb"), p),
        expectedState: "unreadable",
      },
      {
        name: "kicad9-json-lock",
        filename: "~board.kicad_pcb.lck",
        setup: (p) =>
          writeFile(p, JSON.stringify({ hostname: "workstation", username: "engineer" })),
        expectedState: "ambiguous",
      },
    ];

    for (const tc of cases) {
      const lockPath = join(boardDir, tc.filename);
      await tc.setup(lockPath);
      try {
        const inspected = await inspectExternalKicadLocks(boardDir);
        expect(inspected).toHaveLength(1);
        expect(inspected[0]?.state).toBe(tc.expectedState);

        await expect(
          runMutationTransaction({
            project: proj,
            operation: "pcb_place",
            board: "board.kicad_pcb",
            normalizedArgs: { tc: tc.name },
            apply: async () => {
              await writeFile(join(boardDir, "board.kicad_pcb"), "SHOULD NOT WRITE");
              return "bad";
            },
          }),
        ).rejects.toMatchObject({
          code: "precondition",
          data: { code: "kicad_lock_active" },
        });

        // Board unchanged and lock file NEVER auto-deleted
        expect(await readFile(join(boardDir, "board.kicad_pcb"), "utf8")).toBe(beforeBoard);
        expect((await inspectExternalKicadLocks(boardDir)).length).toBe(1);
      } finally {
        await rm(lockPath, { force: true });
      }
    }

    // Read-only assertion passes once locks are cleared
    await expect(assertNoExternalKicadLocks(boardDir, "pcb_place")).resolves.toBeUndefined();

    // Verify KiCad 9 JSON lock preserves hostname and username metadata
    const k9Lock = join(boardDir, "~board.kicad_pcb.lck");
    await writeFile(k9Lock, JSON.stringify({ hostname: "bench-linux", username: "fab" }));
    try {
      const parsed = await inspectExternalKicadLocks(boardDir);
      expect(parsed[0]).toMatchObject({
        state: "ambiguous",
        host: "bench-linux",
        user: "fab",
        pid: null,
      });
    } finally {
      await rm(k9Lock, { force: true });
    }
  });

  test("a directly opened board is protected without blocking a sibling PCB", async () => {
    const dir = await makeTempDir("fabdesk-board-lock-");
    await seedManagedProject(dir, "prj_siblings", "Siblings");
    const project = makeFakeProjectHandle(dir);
    const lock = join(dir, "~other.kicad_pcb.lck");
    const owner = JSON.stringify({ hostname: "bench", username: "engineer" });
    await writeFile(lock, owner);
    await writeFile(join(dir, "other.kicad_pcb"), "(kicad_pcb)");
    const place = (board: string) =>
      runMutationTransaction({
        project,
        board,
        operation: "pcb_place",
        normalizedArgs: {},
        stage: async (_, staged) =>
          writeFile(join(staged.dir, board), "(kicad_pcb (generator placed))"),
      });
    await expect(place("other.kicad_pcb")).rejects.toMatchObject({
      data: { code: "kicad_lock_active" },
    });
    await place("board.kicad_pcb");
    expect(await readFile(join(dir, "other.kicad_pcb"), "utf8")).toBe("(kicad_pcb)");
    expect(await readFile(lock, "utf8")).toBe(owner);
    await rm(lock);
    await place("other.kicad_pcb");
    expect(await readFile(join(dir, "other.kicad_pcb"), "utf8")).toContain("placed");
  });

  test("a save after staged publication cannot become the operation's receipt", async () => {
    const dir = await makeTempDir("fabdesk-late-revision-");
    await seedManagedProject(dir, "prj_late", "Late revision");
    const project = makeFakeProjectHandle(dir);
    const target = join(dir, "board.kicad_pcb");
    const write = () =>
      runMutationTransaction({
        project,
        operation: "pcb_place",
        board: "board.kicad_pcb",
        normalizedArgs: {},
        idempotencyKey: "late-save",
        stage: async (_, staged) =>
          writeFile(join(staged.dir, "board.kicad_pcb"), "(kicad_pcb (generator candidate))"),
        onBeforeCommit: async () => writeFile(target, "(kicad_pcb (generator external))"),
      });
    const error = await write().then(
      () => null,
      (err) => err,
    );
    expect(error?.data.code).toBe("stale_revision");
    expect(
      await readFile(join(error.data.candidatePreservedAt, "board.kicad_pcb"), "utf8"),
    ).toContain("candidate");
    await expect(write()).rejects.toMatchObject({ data: { code: "mutation_needs_recovery" } });
    expect(await readFile(target, "utf8")).toContain("external");
  });

  test("mid-mutation external GUI save + lock never overwrites newer GUI save, late onBeforeCommit lock flags needs_recovery, and rollbackMutation refuses active KiCad locks", async () => {
    const root = await makeTempDir("fabdesk-pr7-mid-kicad-");
    const boardDir = join(root, "board");
    await seedManagedProject(boardDir, "prj_mid", "Mid Lock Board");
    const proj = makeFakeProjectHandle(boardDir, "prj_mid", "Mid Lock Board");
    const lockPath = join(boardDir, "~board.kicad_pcb.lck");

    // 1. External GUI creates lock and saves newer_gui_save DURING apply() -> MUST NOT overwrite newer_gui_save with preimage!
    let caught: ToolError | null = null;
    try {
      await runMutationTransaction({
        project: proj,
        operation: "pcb_place",
        board: "board.kicad_pcb",
        idempotencyKey: "mid-lock-gui-save-1",
        normalizedArgs: { ref: "R1" },
        apply: async () => {
          await writeFile(
            join(boardDir, "board.kicad_pcb"),
            '(kicad_pcb (version 20240108) (generator "fabplane_candidate") (layers (0 "F.Cu" signal)))\n',
          );
          // Simulate external KiCad GUI locking and saving newer work
          await writeFile(lockPath, `${process.pid}\n`);
          await writeFile(
            join(boardDir, "board.kicad_pcb"),
            '(kicad_pcb (version 20240108) (generator "newer_gui_save") (layers (0 "F.Cu" signal)))\n',
          );
          return { ok: true };
        },
      });
    } catch (e) {
      caught = e as ToolError;
    }
    expect(caught).toBeInstanceOf(ToolError);
    expect(caught?.data?.["code"]).toBe("mutation_needs_recovery");
    expect(caught?.data?.["reason"]).toBe("kicad_lock_active");
    expect(caught?.data?.["originalRestored"]).toBe(false);
    // Newer external GUI save MUST remain intact on the canonical board!
    expect(await readFile(join(boardDir, "board.kicad_pcb"), "utf8")).toContain("newer_gui_save");
    await rm(lockPath, { force: true });

    // 2. Late KiCad lock appearing during onBeforeCommit -> refuses receipt commit and flags needs_recovery
    let lateCaught: ToolError | null = null;
    try {
      await runMutationTransaction({
        project: proj,
        operation: "pcb_place",
        board: "board.kicad_pcb",
        idempotencyKey: "late-commit-lock-1",
        normalizedArgs: { ref: "R_late" },
        apply: async () => {
          await writeFile(
            join(boardDir, "board.kicad_pcb"),
            '(kicad_pcb (version 20240108) (generator "before-late-lock") (layers (0 "F.Cu" signal)))\n',
          );
          return { ok: true };
        },
        onBeforeCommit: async () => {
          await writeFile(lockPath, `${process.pid}\n`);
        },
      });
    } catch (e) {
      lateCaught = e as ToolError;
    }
    expect(lateCaught).toBeInstanceOf(ToolError);
    expect(lateCaught?.data?.["code"]).toBe("mutation_needs_recovery");
    expect(lateCaught?.data?.["reason"]).toBe("kicad_lock_active");
    expect(lateCaught?.data?.["originalRestored"]).toBe(false);

    // 2b. Retrying the SAME idempotencyKey while locked (and even after lock removal) MUST NOT silently commit!
    await expect(
      runMutationTransaction({
        project: proj,
        operation: "pcb_place",
        board: "board.kicad_pcb",
        idempotencyKey: "late-commit-lock-1",
        normalizedArgs: { ref: "R_late" },
        apply: async () => ({ ok: true }),
      }),
    ).rejects.toMatchObject({
      code: "precondition",
      data: { code: "mutation_needs_recovery", idempotencyKey: "late-commit-lock-1" },
    });
    await rm(lockPath, { force: true });
    await expect(
      runMutationTransaction({
        project: proj,
        operation: "pcb_place",
        board: "board.kicad_pcb",
        idempotencyKey: "late-commit-lock-1",
        normalizedArgs: { ref: "R_late" },
        apply: async () => ({ ok: true }),
      }),
    ).rejects.toMatchObject({
      code: "precondition",
      data: { code: "mutation_needs_recovery", idempotencyKey: "late-commit-lock-1" },
    });

    // 3. Independent candidate staging preserves BOTH versions in BOTH write orders!
    for (const order of ["fabplane-then-kicad", "kicad-then-fabplane"] as const) {
      await writeFile(
        join(boardDir, "board.kicad_pcb"),
        '(kicad_pcb (version 20240108) (generator "base") (layers (0 "F.Cu" signal)))\n',
      );
      let stageErr: ToolError | null = null;
      try {
        await runMutationTransaction({
          project: proj,
          operation: "pcb_place",
          board: "board.kicad_pcb",
          idempotencyKey: `staged-${order}`,
          normalizedArgs: { order },
          stage: async (_beforeRev, stagedProject) => {
            if (order === "kicad-then-fabplane") {
              await writeFile(
                join(boardDir, "board.kicad_pcb"),
                `(kicad_pcb (version 20240108) (generator "kicad-save-${order}") (layers (0 "F.Cu" signal)))\n`,
              );
            }
            await writeFile(
              join(stagedProject.dir, "board.kicad_pcb"),
              `(kicad_pcb (version 20240108) (generator "fabplane-candidate-${order}") (layers (0 "F.Cu" signal)))\n`,
            );
            if (order === "fabplane-then-kicad") {
              await writeFile(
                join(boardDir, "board.kicad_pcb"),
                `(kicad_pcb (version 20240108) (generator "kicad-save-${order}") (layers (0 "F.Cu" signal)))\n`,
              );
            }
            return { ok: true };
          },
        });
      } catch (e) {
        stageErr = e as ToolError;
      }
      expect(stageErr).toBeInstanceOf(ToolError);
      expect(stageErr?.data?.["code"]).toBe("stale_revision");
      const preservedDir = stageErr!.data!["candidatePreservedAt"] as string;
      expect(typeof preservedDir).toBe("string");
      // Canonical board keeps KiCad's newer save; preserved conflict dir keeps Fabplane's candidate!
      expect(await readFile(join(boardDir, "board.kicad_pcb"), "utf8")).toContain(
        `kicad-save-${order}`,
      );
      expect(await readFile(join(preservedDir, "board.kicad_pcb"), "utf8")).toContain(
        `fabplane-candidate-${order}`,
      );
    }

    // 3b. Production createV2Registry().invoke("pcb_place", ...) uses independent staging in BOTH write orders!
    const v2Registry = createV2Registry();
    for (const order of ["fabplane-then-kicad", "kicad-then-fabplane"] as const) {
      await writeFile(
        join(boardDir, "board.kicad_pcb"),
        '(kicad_pcb (version 20240108) (generator "v2-base") (layers (0 "F.Cu" signal)))\n',
      );
      const ctx = makeContext({
        project: proj,
        services: {
          runtimeId: "rt_v2_staged",
          runtimeMode: "daemon",
          principal: () => null,
          design: {
            unsavedDocuments: async () => [],
            query: async () => [],
            placeFootprints: async (targetDir: string) => {
              // Production handler MUST receive the isolated stage dir, never canonical boardDir!
              expect(await realpath(targetDir)).not.toBe(await realpath(boardDir));
              if (order === "kicad-then-fabplane") {
                await writeFile(
                  join(boardDir, "board.kicad_pcb"),
                  `(kicad_pcb (version 20240108) (generator "v2-kicad-${order}") (layers (0 "F.Cu" signal)))\n`,
                );
              }
              await writeFile(
                join(targetDir, "board.kicad_pcb"),
                `(kicad_pcb (version 20240108) (generator "v2-fabplane-${order}") (layers (0 "F.Cu" signal)))\n`,
              );
              if (order === "fabplane-then-kicad") {
                await writeFile(
                  join(boardDir, "board.kicad_pcb"),
                  `(kicad_pcb (version 20240108) (generator "v2-kicad-${order}") (layers (0 "F.Cu" signal)))\n`,
                );
              }
              return {
                placed: 1,
                skipped: 0,
                moved: ["R1"],
                missing: [],
                notFound: [],
                unchanged: [],
              };
            },
          },
        } as unknown as CoreServices,
      });

      let invokeErr: ToolError | null = null;
      try {
        await v2Registry.invoke(
          "pcb_place",
          {
            placements: [{ reference: "R1", position: { x: 10, y: 10 } }],
            idempotencyKey: `v2-place-${order}`,
          },
          () => ctx,
        );
      } catch (e) {
        invokeErr = e as ToolError;
      }
      expect(invokeErr).toBeInstanceOf(ToolError);
      expect(invokeErr?.data?.["code"]).toBe("stale_revision");
      const preservedDir = invokeErr!.data!["candidatePreservedAt"] as string;
      expect(typeof preservedDir).toBe("string");
      // Canonical board retains KiCad's save; preserved conflict dir retains Fabplane's staged candidate!
      expect(await readFile(join(boardDir, "board.kicad_pcb"), "utf8")).toContain(
        `v2-kicad-${order}`,
      );
      expect(await readFile(join(preservedDir, "board.kicad_pcb"), "utf8")).toContain(
        `v2-fabplane-${order}`,
      );
    }

    // 3c. Owned staging dir hosting Fabplane's own kicad-cli api-server ~board.kicad_pro.lck succeeds
    //     AND releases every staging session on success, failure, and conflict (zero leaked sessions)!
    const openedStageSessions = new Set<string>();
    const releasedStageSessions: string[] = [];
    const ownedStageCtx = makeContext({
      project: proj,
      services: {
        runtimeId: "rt_owned_stage",
        runtimeMode: "standalone",
        principal: () => null,
        design: {
          unsavedDocuments: async () => [],
          query: async () => [],
          release: async (dir: string) => {
            openedStageSessions.delete(dir);
            releasedStageSessions.push(dir);
          },
          placeFootprints: async (
            targetDir: string,
            placements: Array<{ position?: { x: number; y: number } }>,
          ) => {
            expect(isOwnedStagingDir(targetDir)).toBe(true);
            openedStageSessions.add(targetDir);
            // Simulate kicad-cli api-server creating its own ~board.kicad_pro.lck inside stageDir
            await writeFile(join(targetDir, "~board.kicad_pro.lck"), `${process.pid}\n`);
            const x = placements[0]?.position?.x ?? 0;
            if (x === 999) throw new Error("simulated placement failure");
            await writeFile(
              join(targetDir, "board.kicad_pcb"),
              `(kicad_pcb (version 20240108) (generator "owned-stage-placed-${x}") (layers (0 "F.Cu" signal)))\n`,
            );
            return {
              placed: 1,
              skipped: 0,
              moved: ["R1"],
              missing: [],
              notFound: [],
              unchanged: [],
            };
          },
        },
      } as unknown as CoreServices,
    });
    for (let i = 1; i <= 3; i++) {
      await v2Registry.invoke(
        "pcb_place",
        {
          placements: [{ reference: "R1", position: { x: 10 + i, y: 14 } }],
          idempotencyKey: `owned-stage-success-${i}`,
        },
        () => ownedStageCtx,
      );
    }
    expect(await readFile(join(boardDir, "board.kicad_pcb"), "utf8")).toContain(
      "owned-stage-placed-13",
    );
    await expect(
      v2Registry.invoke(
        "pcb_place",
        {
          placements: [{ reference: "R1", position: { x: 999, y: 14 } }],
          idempotencyKey: "owned-stage-fail-1",
        },
        () => ownedStageCtx,
      ),
    ).rejects.toThrow("simulated placement failure");
    // All 4 staging sessions (3 successes + 1 failure) were released; zero leaked sessions remain!
    expect(releasedStageSessions.length).toBe(4);
    expect(openedStageSessions.size).toBe(0);

    // 3d. schematic_edit refuses saved mutation when schematic has unsaved live edits, but allows save: false
    let schEditCalls = 0;
    const unsavedSchCtx = makeContext({
      project: proj,
      services: {
        runtimeId: "rt_sch_unsaved",
        runtimeMode: "daemon",
        principal: () => null,
        design: {
          unsavedDocuments: async () => ["board.kicad_sch"],
          schematicEdit: async () => {
            schEditCalls++;
            return {
              revision: "1",
              created: {
                symbols: 0,
                wires: 0,
                localLabels: 1,
                globalLabels: 0,
                junctions: 0,
                noConnects: 0,
                texts: 0,
              },
              updated: { symbols: 0 },
              deleted: 0,
              saved: false,
            };
          },
        },
      } as unknown as CoreServices,
    });
    await expect(
      v2Registry.invoke(
        "schematic_edit",
        {
          save: true,
          localLabels: [{ text: "SIG_TEST", position: { x: 10, y: 10 } }],
          idempotencyKey: "sch-unsaved-blocked-1",
        },
        () => unsavedSchCtx,
      ),
    ).rejects.toMatchObject({
      code: "precondition",
      data: { code: "live_unsaved_edits", unsavedDocuments: ["board.kicad_sch"] },
    });
    expect(schEditCalls).toBe(0);

    await v2Registry.invoke(
      "schematic_edit",
      {
        save: false,
        localLabels: [{ text: "SIG_LIVE", position: { x: 10, y: 10 } }],
      },
      () => unsavedSchCtx,
    );
    expect(schEditCalls).toBe(1);

    // 4. Commit a clean mutation, then create an active KiCad lock -> rollbackMutation MUST refuse
    const committed = await runMutationTransaction({
      project: proj,
      operation: "pcb_place",
      board: "board.kicad_pcb",
      idempotencyKey: "rollback-lock-1",
      normalizedArgs: { ref: "R2" },
      apply: async () => {
        await writeFile(
          join(boardDir, "board.kicad_pcb"),
          '(kicad_pcb (version 20240108) (generator "committed-v2") (layers (0 "F.Cu" signal)))\n',
        );
        return { ok: true };
      },
    });
    expect(committed.idempotencyKey).toBe("rollback-lock-1");

    await writeFile(lockPath, `${process.pid}\n`);
    try {
      await expect(rollbackMutation(boardDir, "rollback-lock-1")).rejects.toMatchObject({
        code: "precondition",
        data: { code: "kicad_lock_active" },
      });
      // Board must still be committed-v2 (rollback did NOT overwrite under active lock)
      expect(await readFile(join(boardDir, "board.kicad_pcb"), "utf8")).toContain("committed-v2");
    } finally {
      await rm(lockPath, { force: true });
    }
  });

  test("HTTP PUT catches late KiCad lock during unsaved check and concurrent external save without caller expectedRevision", async () => {
    const home = await makeTempDir("fabdesk-pr7-http-race-");
    let unsavedHook: ((callIndex: number, dir: string) => Promise<void>) | null = null;
    let unsavedCalls = 0;

    const daemon = await serve({
      dataDir: home,
      port: 0,
      localAuth: true,
      quiet: true,
      noHandshake: true,
      watchProjects: false,
      services: ({ projects, bus, store, auth }) =>
        ({
          runtimeId: "rt_http_race",
          runtimeMode: "daemon",
          projects,
          bus,
          routeRuns: store.routeRuns,
          principal: () => auth.principal(),
          design: {
            status: async () => ({ url: "", ok: false }),
            build: async () => ({}),
            unsavedDocuments: async (dir: string) => {
              unsavedCalls++;
              await unsavedHook?.(unsavedCalls, dir);
              return [];
            },
          },
          kicad: { resolveCli: async () => null },
          dispose: async () => {},
        }) as unknown as CoreServices,
    });

    try {
      const created = await daemon.projects.create("HTTP Race Board");
      const boardPath = join(created.path, "board.kicad_pcb");
      await writeFile(
        boardPath,
        '(kicad_pcb (version 20240108) (generator "initial") (layers (0 "F.Cu" signal)))\n',
      );
      const revInitial = (await captureDesignRevisionFromDirectory(created.path)).revisionId;

      // Case A: KiCad lock appears during the second unsavedDocuments check with matching expectedRevision
      unsavedCalls = 0;
      unsavedHook = async (n, dir) => {
        if (n === 2) await writeFile(join(dir, "~board.kicad_pcb.lck"), `${process.pid}\n`);
      };
      const resA = await fetch(`${daemon.url}/projects/${created.id}/files/board.kicad_pcb`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${daemon.token}`,
          "x-fabdesk-expected-revision": revInitial,
        },
        body: '(kicad_pcb (version 20240108) (generator "http-overwrite-a") (layers (0 "F.Cu" signal)))\n',
      });
      expect(resA.status).toBe(409);
      const bodyA = (await resA.json()) as { code?: string; candidatePreservedAt?: string };
      expect(bodyA.code).toBe("kicad_lock_active");
      expect(typeof bodyA.candidatePreservedAt).toBe("string");
      expect(await readFile(boardPath, "utf8")).toContain("initial");
      await rm(join(created.path, "~board.kicad_pcb.lck"), { force: true });

      // Case B: External save occurs during preflight WITHOUT caller-provided expectedRevision
      unsavedCalls = 0;
      unsavedHook = async (n, dir) => {
        if (n === 1) {
          await writeFile(
            join(dir, "board.kicad_pcb"),
            '(kicad_pcb (version 20240108) (generator "external-preflight-save") (layers (0 "F.Cu" signal)))\n',
          );
        }
      };
      const resB = await fetch(`${daemon.url}/projects/${created.id}/files/board.kicad_pcb`, {
        method: "PUT",
        headers: { authorization: `Bearer ${daemon.token}` },
        body: '(kicad_pcb (version 20240108) (generator "http-overwrite-b") (layers (0 "F.Cu" signal)))\n',
      });
      expect(resB.status).toBe(409);
      const bodyB = (await resB.json()) as { code?: string; candidatePreservedAt?: string };
      expect(bodyB.code).toBe("stale_revision");
      expect(typeof bodyB.candidatePreservedAt).toBe("string");
      // Newer external save MUST survive untouched!
      expect(await readFile(boardPath, "utf8")).toContain("external-preflight-save");
    } finally {
      await daemon.close();
    }
  });

  test("standalone unsavedDocuments does not spawn the engineering bridge when no live session is open", async () => {
    const home = await makeTempDir("fabdesk-pr7-nospawn-");
    const boardDir = join(home, "board");
    await seedManagedProject(boardDir, "prj_nospawn", "No Spawn Board");
    const store = Store.open(join(home, "core.sqlite"));
    const bus = new EventBus();
    const projects = new ProjectStore(store.projects, join(home, "projects"), (e) => bus.emit(e), {
      watch: false,
    });
    await projects.init();

    const services = await createServices({
      version: "0.0.1-test",
      runtimeId: "rt_standalone_nospawn",
      runtimeMode: "standalone",
      channel: "public",
      settings: () => store.settings.get(),
      projects,
      bus,
      routeRuns: store.routeRuns,
      principal: () => null,
      home,
    });
    try {
      // Before and after unsavedDocuments(), bridge must remain stopped (never launched)
      const before = await services.design.status();
      expect(before.ok).toBe(false);
      expect(await services.design.unsavedDocuments?.(boardDir)).toEqual([]);
      const after = await services.design.status();
      expect(after.ok).toBe(false);
    } finally {
      await services.dispose();
      store.close();
    }
  });

  test("HTTP PUT /projects/:id/files/* enforces writer lock, external KiCad lock, and expected revision", async () => {
    const home = await makeTempDir("fabdesk-pr7-http-lock-");
    const daemon = await serve({
      dataDir: home,
      port: 0,
      localAuth: true,
      quiet: true,
      noHandshake: true,
      watchProjects: false,
      services: ({ projects, bus, store, auth }) =>
        ({
          runtimeId: "rt_http_test",
          runtimeMode: "daemon",
          projects,
          bus,
          routeRuns: store.routeRuns,
          principal: () => auth.principal(),
          design: {
            status: async () => ({ url: "", ok: false }),
            build: async () => ({}),
            unsavedDocuments: async () => [],
          },
          kicad: { resolveCli: async () => null },
          dispose: async () => {},
        }) as unknown as CoreServices,
    });

    try {
      const created = await daemon.projects.create("HTTP Protected Board");
      await writeFile(
        join(created.path, "board.kicad_pcb"),
        '(kicad_pcb (version 20240108) (generator "v1") (layers (0 "F.Cu" signal)))\n',
      );
      const rev1 = (await captureDesignRevisionFromDirectory(created.path)).revisionId;

      const putBoard = (body: string, expectedRev?: string) =>
        fetch(`${daemon.url}/projects/${created.id}/files/board.kicad_pcb`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${daemon.token}`,
            ...(expectedRev ? { "x-fabdesk-expected-revision": expectedRev } : {}),
          },
          body,
        });

      // 1. Stale expectedRevision rejected with 409
      const staleRes = await putBoard("stale", "0000000000000000");
      expect(staleRes.status).toBe(409);
      expect(((await staleRes.json()) as { code?: string }).code).toBe("stale_revision");

      // 2. External KiCad lock rejected with 409
      const kicadLock = join(created.path, "~board.kicad_pcb.lck");
      await writeFile(kicadLock, `${process.pid}\n`);
      const kicadRes = await putBoard("blocked-by-kicad", rev1);
      expect(kicadRes.status).toBe(409);
      expect(((await kicadRes.json()) as { code?: string }).code).toBe("kicad_lock_active");
      await rm(kicadLock, { force: true });

      // 3. Cross-process writer lock (from a different TMPDIR) rejected with 409
      const canonical = await realpath(created.path);
      const lockDir = resolveCanonicalLockDir(canonical);
      const holderScript = join(home, "http-holder.ts");
      await writeFile(
        holderScript,
        `
        import { mkdir, writeFile } from "node:fs/promises";
        import { join } from "node:path";
        import { Database } from "bun:sqlite";
        await mkdir(process.argv[2]!, { recursive: true });
        const db = new Database(join(process.argv[2]!, "writer.sqlite"));
        db.run("PRAGMA busy_timeout=0");
        db.run("BEGIN IMMEDIATE");
        await writeFile(join(process.argv[2]!, "writer.owner.json"), JSON.stringify({
          pid: process.pid, runtimeId: "rt_ext", runtimeMode: "standalone",
          sessionId: null, projectId: "${created.id}", canonicalProjectDir: "${canonical}",
          board: "board.kicad_pcb", operation: "board_route", startedAt: new Date().toISOString()
        }));
        process.stdout.write("LOCKED\\n");
        // Keep the connection reachable: once collected, its finalizer closes it and drops the lock.
        setInterval(() => db.filename, 10_000);
      `,
      );
      const otherTmp = await makeTempDir("fabdesk-pr7-http-tmp-");
      const holder = Bun.spawn([process.execPath, holderScript, lockDir], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, TMPDIR: otherTmp },
      });
      try {
        const r = holder.stdout.getReader();
        let buf = "";
        while (!buf.includes("LOCKED")) {
          const { value, done } = await r.read();
          if (done) break;
          buf += new TextDecoder().decode(value);
        }
        r.releaseLock();
        const lockRes = await putBoard("blocked-by-writer", rev1);
        expect(lockRes.status).toBe(409);
        expect(((await lockRes.json()) as { code?: string }).code).toBe("writer_lock_held");
      } finally {
        holder.kill("SIGKILL");
        await holder.exited;
      }

      // 4. Once unlocked with matching expectedRevision, PUT succeeds with 200
      const okRes = await putBoard(
        '(kicad_pcb (version 20240108) (generator "v2") (layers (0 "F.Cu" signal)))\n',
        rev1,
      );
      expect(okRes.status).toBe(200);
      const okBody = (await okRes.json()) as { ok: boolean; revision?: string };
      expect(okBody.ok).toBe(true);
      expect(okBody.revision).toBeDefined();
      expect(okBody.revision).not.toBe(rev1);
    } finally {
      await daemon.close();
    }
  });

  test("per-job stale recovery preserves only live owners", async () => {
    const home = await makeTempDir("fabdesk-pr7-xproc-");
    const dbPath = resolveConfig({ dataDir: home }).dbPath;

    // Seed two jobs: one owned by live PID (this process), one owned by dead PID (999999999)
    const preStore = Store.open(dbPath);
    preStore.jobs.insert({
      id: "job_live_owner",
      kind: "board_route",
      projectId: "prj_1",
      ownerPid: process.pid,
    });
    preStore.jobs.update("job_live_owner", {
      status: "running",
      startedAt: new Date().toISOString(),
    });
    preStore.jobs.insert({
      id: "job_dead_owner",
      kind: "board_route",
      projectId: "prj_2",
      ownerPid: 999_999_999,
    });
    preStore.jobs.update("job_dead_owner", {
      status: "running",
      startedAt: new Date().toISOString(),
    });
    preStore.close();

    const daemon = await serve({
      dataDir: home,
      port: 0,
      localAuth: true,
      quiet: true,
      noHandshake: true,
      watchProjects: false,
      services: ({ projects, bus, store, auth }) =>
        ({
          runtimeId: "rt_desktop_xproc",
          runtimeMode: "daemon",
          projects,
          bus,
          routeRuns: store.routeRuns,
          principal: () => auth.principal(),
          design: { status: async () => ({ url: "", ok: false }), build: async () => ({}) },
          kicad: { resolveCli: async () => null },
          dispose: async () => {},
        }) as unknown as CoreServices,
    });

    try {
      // Per-job stale recovery: live-owned job preserved, dead-owned job failed independently!
      expect(daemon.store.jobs.get("job_live_owner")?.status).toBe("running");
      expect(daemon.store.jobs.get("job_dead_owner")?.status).toBe("failed");
    } finally {
      await daemon.close();
    }
  });

  test("unsavedDocuments fails closed when an open live KiCad session cannot be inspected", async () => {
    const sessions = new FpPcbSessions(() => {
      throw new Error("bridge unreachable");
    });
    // No open session -> confirmed clean []
    expect(await sessions.unsavedDocuments(join(tmpdir(), "no-open-session"))).toEqual([]);

    // Simulate an open session whose document query fails -> MUST throw NativeRevisionConflict (never [])
    (sessions as unknown as { open: Map<string, Promise<unknown>> }).open.set(
      join(tmpdir(), "broken-live-session"),
      Promise.resolve({
        id: "s1",
        path: join(tmpdir(), "broken-live-session/board.kicad_pro"),
        ws: { close: async () => {} },
        kicad: {
          currentBoard: async () => {
            throw new Error("socket closed");
          },
          currentSchematic: async () => null,
        },
      }),
    );

    await expect(
      sessions.unsavedDocuments(join(tmpdir(), "broken-live-session")),
    ).rejects.toBeInstanceOf(NativeRevisionConflict);
  });

  test("proxied HTTP MCP session forwards caller cwd to reject ambiguous sibling worktree writes", async () => {
    const root = await makeTempDir("fabdesk-pr7-proxy-cwd-");
    const home = join(root, "home");
    const mainDir = join(root, "main-board");
    const wtDir = join(root, "wt-board");
    await seedManagedProject(mainDir, "prj_proxy_wt", "Proxy WT Board");

    runGit(mainDir, ["init"]);
    runGit(mainDir, ["add", "."]);
    runGit(mainDir, ["commit", "-m", "init"]);
    runGit(mainDir, ["worktree", "add", "-b", "wt-branch", wtDir]);

    const daemon = await serve({
      dataDir: home,
      port: 0,
      localAuth: true,
      quiet: true,
      noHandshake: true,
      watchProjects: false,
      services: ({ projects, bus, store, auth }) =>
        ({
          runtimeId: "rt_proxy_cwd",
          runtimeMode: "daemon",
          projects,
          bus,
          routeRuns: store.routeRuns,
          principal: () => auth.principal(),
          design: { status: async () => ({ url: "", ok: false }), build: async () => ({}) },
          kicad: { resolveCli: async () => null },
          dispose: async () => {},
        }) as unknown as CoreServices,
    });

    try {
      const now = new Date().toISOString();
      daemon.store.projects.upsert({
        id: "prj_proxy_wt",
        name: "Proxy WT Board",
        slug: "proxy-wt-board",
        path: mainDir,
        createdAt: now,
        updatedAt: now,
      });

      // Open Streamable HTTP MCP session passing ?cwd=<wtDir> (as proxyToDaemon does)
      const url = new URL(`${daemon.url}/mcp`);
      url.searchParams.set("cwd", wtDir);
      const transport = new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      });
      const client = new Client({ name: "wt-client", version: "1.0.0" }, { capabilities: {} });
      await client.connect(transport as never);
      try {
        // Calling a mutating tool by non-explicit project ID from sibling worktree cwd must fail with project_worktree_conflict
        const res = await client.callTool({
          name: "pcb_outline",
          arguments: { project: "prj_proxy_wt", widthMm: 50, heightMm: 40 },
        });
        expect(res.isError).toBe(true);
        const text = (res.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
        expect(text).toContain("Ambiguous main/worktree target");
      } finally {
        await transport.terminateSession().catch(() => {});
        await client.close();
      }
    } finally {
      await daemon.close();
    }
  });
});

// Keep imports used for type verification
void ToolError;
void runDurable;
void withProjectWriterLock;
