import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { ToolRegistry } from "@fabdesk/tools";
import { TokenSet } from "../src/auth";
import { createContextFactory } from "../src/context";
import { Store } from "../src/db";
import { ProjectStore } from "../src/projects";
import { coreTools } from "../../../packages/tools/src/tools/core";
import { mockServices } from "../../../packages/tools/test/mock-services";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "fabplane-project-create-"));
  const store = Store.open(join(dir, "db.sqlite"));
  const projects = new ProjectStore(store.projects, join(dir, "projects"), () => {}, { watch: false });
  await projects.init();
  cleanups.push(async () => { projects.close(); store.close(); await rm(dir, { recursive: true, force: true }); });
  const carrier = await projects.create("fpdronev0");
  const tokens = new TokenSet("project-create-test-token");
  const token = tokens.mintRunToken({ runId: "run-1", threadId: "thread-1", projectId: carrier.id });
  const factory = createContextFactory({ projects, tokens, services: { ...mockServices(), projects } as never });
  const registry = new ToolRegistry();
  for (const def of coreTools) registry.add(def);
  const call = (name: string, args = {}) =>
    registry.invoke(name, args, (projectRef, def) =>
      factory({ token, ...(projectRef ? { projectRef } : {}), def, signal: new AbortController().signal, progress: () => {} }));
  return { projects, carrier, call };
}

test("a run on one board's project creates the project for a second board and can address it", async () => {
  const { projects, carrier, call } = await fixture();
  const result = await call("project_create", { name: "fpdronev0-compute", layers: 10 });
  const created = result.json as { projectId: string; dir: string; layers: number; createdFromProjectId: string };
  expect(created.createdFromProjectId).toBe(carrier.id);
  expect(created.layers).toBe(10);

  const compute = await projects.handle(created.projectId);
  const first = await projects.handle(carrier.id);
  expect(compute?.name).toBe("fpdronev0-compute");
  expect(compute?.manifest().board.layers).toBe(10);
  expect(compute?.manifest().ideaDraft).toBeUndefined();
  // a sibling folder, and the first board's project is untouched
  expect(dirname(created.dir)).toBe(dirname(first!.dir));
  expect((await stat(created.dir)).isDirectory()).toBe(true);
  expect(first?.manifest().board.layers).toBe(2);

  // the new project is addressable from the same run; unqualified calls stay on the first board
  const other = await call("project_status", { project: created.projectId });
  expect(JSON.stringify(other)).toContain("fpdronev0-compute");
  expect(JSON.stringify(await call("project_status"))).not.toContain("fpdronev0-compute");
});

test("an existing project name is refused rather than duplicated, and a real project points to project_create", async () => {
  const { projects, call } = await fixture();
  await call("project_create", { name: "fpdronev0-compute" });
  await expect(call("project_create", { name: "FPDroneV0-Compute" })).rejects.toThrow("already exists");
  expect((await projects.list()).filter((p) => p.name.toLowerCase() === "fpdronev0-compute")).toHaveLength(1);
  await expect(call("request_project_creation", { instruction: "Build the compute board" })).rejects.toThrow("project_create");
});
