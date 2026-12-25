import { expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RouteTaskQueue } from "../../../apps/core/src/route-tasks";
import { createRegistry } from "../src";
import { governor, ResourceGovernor, setGovernor } from "../src/resources";
import { createRouterRegistry } from "../src/routers/registry";
import { contextFactory, mockServices, tempProject } from "./mock-services";

const pcb = '(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (net "GND"))';
const terminal = new Set(["failed", "cancelled", "completed", "timed_out"]);
const until = async (predicate: () => boolean) => {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error("Timed out waiting for durable route state");
};

test("legacy TraceMaker shares one daemon reservation across projects and board_route", async () => {
  const projects = await Promise.all(["tm-resource-a", "tm-resource-b", "tm-resource-c"].map(async name => {
    const project = await tempProject(name);
    await writeFile(join(project.dir, "board.kicad_pcb"), pcb);
    await writeFile(join(project.dir, "board.kicad_pro"), "{}");
    return project;
  }));
  const [a, b, c] = projects;
  const home = await mkdtemp(join(tmpdir(), "tm-resources-"));
  const binary = join(home, "tracemaker");
  if (process.platform === "win32") {
    // No TraceMaker process should ever launch in this regression; supply a
    // regular file recognized by the existing executable-override registry.
    await writeFile(binary, "");
  } else {
    await writeFile(binary, "#!/bin/sh\nexit 99\n");
    await chmod(binary, 0o755);
  }
  const routers = createRouterRegistry({ home, env: { TRACEMAKER_BIN: binary } });
  const base = mockServices(projects);
  const preflights: string[] = [];
  const cancelled: string[] = [];
  let releaseFirst!: () => void;
  const holdFirst = new Promise<void>(resolve => { releaseFirst = resolve; });
  const g = new ResourceGovernor(async () => ({
    memTotalGiB: 48, memAvailableGiB: 40, swapUsedGiB: 0, load1: 1, cpus: 8,
    disk: [{ path: home, freeGiB: 100, totalGiB: 500, freeShare: 0.2 }],
  }));
  const previous = governor();
  setGovernor(g);
  const services = mockServices(projects, {
    routeTasks: new RouteTaskQueue(),
    routers,
    design: {
      ...base.design,
      query: async (dir, select) => {
        if (select === "components") {
          const owner = projects.find(p => dir.startsWith(p.dir))!;
          preflights.push(owner.id);
          if (owner.id === a!.id) await holdFirst;
          throw new Error("controlled preflight stop: no native router launched");
        }
        return [];
      },
      cancelRoute: async dir => { cancelled.push(dir); },
    },
  });
  const registry = createRegistry();
  const invoke = (project: typeof a, name: string, args: Record<string, unknown>) =>
    registry.invoke(name, args, ref => contextFactory(services, project!)({
      def: registry.get(name)!, projectRef: ref, signal: new AbortController().signal, progress: () => {},
    }));
  let v2Lease: Awaited<ReturnType<ResourceGovernor["admit"]>> | undefined;
  try {
    await invoke(a, "route_run", { router: "tracemaker", waitMs: 0 });
    await until(() => preflights.includes(a!.id));
    await invoke(b, "route_run", { router: "tracemaker", waitMs: 0 });
    await until(() => services.routeRuns.latest(b!.id)?.progress.phase === "waiting_resources" || preflights.includes(b!.id));
    expect(preflights).toEqual([a!.id]); // old code reached B while A was still held
    const waiting = services.routeRuns.latest(b!.id)!;
    expect(waiting.state).toBe("queued");
    expect(waiting.progress.diagnostics.at(-1)).toContain("one tracemaker job at a time");
    expect(preflights).toEqual([a!.id]);
    expect(g.running.size).toBe(1);

    await invoke(b, "route_cancel", { runId: waiting.id });
    await until(() => services.routeRuns.get(waiting.id)?.state === "cancelled");
    expect(cancelled).toEqual([]); // cancelled waiter never touched the native engine
    expect(preflights).toEqual([a!.id]);
    expect(g.running.size).toBe(1);

    // The v2 board_route path reserves the same class. Its independent lease
    // must wait for legacy A; legacy C must in turn wait for that lease.
    const v2Pending = g.admit({ cls: "tracemaker", label: "board_route tracemaker", paths: [home] });
    releaseFirst();
    v2Lease = await v2Pending;
    await until(() => terminal.has(services.routeRuns.latest(a!.id)?.state ?? ""));
    await invoke(c, "route_run", { router: "tracemaker", waitMs: 0 });
    await until(() => services.routeRuns.latest(c!.id)?.progress.phase === "waiting_resources");
    expect(preflights).toEqual([a!.id]);
    expect(g.running.size).toBe(1);

    v2Lease.release();
    v2Lease = undefined;
    await until(() => terminal.has(services.routeRuns.latest(c!.id)?.state ?? "") && g.running.size === 0);
    expect(preflights).toEqual([a!.id, c!.id]);
    expect(services.routeRuns.latest(a!.id)?.state).toBe("failed");
    expect(services.routeRuns.latest(c!.id)?.state).toBe("failed");
    for (const project of projects) expect(await readFile(join(project.dir, "board.kicad_pcb"), "utf8")).toBe(pcb);
  } finally {
    releaseFirst();
    v2Lease?.release();
    for (const project of projects) {
      const run = services.routeRuns.latest(project.id);
      if (run && !terminal.has(run.state)) services.routeTasks.cancel(run.id);
    }
    try { await until(() => g.running.size === 0); } finally { setGovernor(previous); }
  }
}, 8000);
