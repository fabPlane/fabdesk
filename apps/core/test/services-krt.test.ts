import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { layout } from "@fabdesk/board-workflow";
import { Settings } from "@fabdesk/protocol";
import { EventBus } from "../src/bus";
import { Store } from "../src/db";
import { ProjectStore } from "../src/projects";
import { createServices } from "../src/services";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function touch(path: string, content = "x") {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function fakeKrtRoot(root: string, version = "0.23.8") {
  const k = layout.krtPaths(root);
  touch(join(k.plugins, "py_router", "route.py"));
  touch(join(k.plugins, "VERSION"), `${version}\n`);
  touch(join(k.plugins, "rust_router", "grid_router.so"));
  touch(k.python[0]!);
  return root;
}

describe("createServices bundled KRT discovery", () => {
  test("discovers FABDESK_BUNDLED_KRT_DIR on normal startup, works offline, and respects explicit overrides", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fabdesk-services-krt-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const bundle = fakeKrtRoot(join(dir, "bundled-krt"), "0.23.8");
    const envOverride = fakeKrtRoot(join(dir, "env-krt"), "0.24.0");
    const settingsOverride = fakeKrtRoot(join(dir, "settings-krt"), "0.25.0");

    const saved = {
      FABDESK_FP_PCB_BUNDLE: process.env.FABDESK_FP_PCB_BUNDLE,
      FREEROUTING_JAR: process.env.FREEROUTING_JAR,
      FABDESK_BUNDLED_KRT_DIR: process.env["FABDESK_BUNDLED_KRT_DIR"],
      FABDESK_KRT_DIR: process.env["FABDESK_KRT_DIR"],
      FABDESK_OFFLINE: process.env["FABDESK_OFFLINE"],
    };
    cleanups.push(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });

    // Discovering a packaged router must not freeze the registry's environment.
    const manifest = join(dir, "pcb", "bundle.json");
    const jar = join(dir, "pcb", "router.jar");
    touch(jar);
    touch(manifest, JSON.stringify({ freerouting: { jar: "router.jar", version: "2.4.1" } }));
    process.env.FABDESK_FP_PCB_BUNDLE = manifest;
    delete process.env.FREEROUTING_JAR;
    process.env["FABDESK_BUNDLED_KRT_DIR"] = bundle;
    delete process.env["FABDESK_KRT_DIR"];
    process.env["FABDESK_OFFLINE"] = "1";

    let krtDir: string | null = null;
    const store = Store.open(join(dir, "core.sqlite"));
    cleanups.push(() => store.close());
    const projects = new ProjectStore(join(dir, "projects"));
    const services = await createServices({
      version: "0.0.0-test",
      channel: "dev",
      settings: () => Settings.parse({ ...(krtDir ? { krtDir } : {}) }),
      projects,
      bus: new EventBus(),
      routeRuns: store.routeRuns,
      principal: () => null,
      home: join(dir, "home"),
    });
    cleanups.push(() => services.dispose());

    expect(services.routers.get("freerouting")).toMatchObject({ state: "bundled", path: jar });
    expect(process.env.FREEROUTING_JAR).toBeUndefined();

    // Without explicit overrides, bundled KRT is discovered and offline ensure returns its path.
    expect(services.routers.get("krt")).toMatchObject({
      state: "bundled",
      ready: true,
      path: bundle,
      versionInstalled: "0.23.8",
    });
    expect(await services.routers.ensure("krt")).toEqual({ id: "krt", path: bundle });

    // Explicit FABDESK_KRT_DIR beats bundled KRT.
    process.env["FABDESK_KRT_DIR"] = envOverride;
    expect(services.routers.get("krt")).toMatchObject({
      state: "installed",
      ready: true,
      path: envOverride,
      overriddenBy: "FABDESK_KRT_DIR",
    });

    // Explicit Settings krtDir beats FABDESK_KRT_DIR and bundled KRT.
    krtDir = settingsOverride;
    expect(services.routers.get("krt")).toMatchObject({
      state: "installed",
      ready: true,
      path: settingsOverride,
      overriddenBy: "Settings krtDir",
    });

    // A broken explicit override is reported honestly instead of silently falling back to bundled.
    krtDir = join(dir, "missing-krt");
    expect(services.routers.get("krt").ready).toBe(false);
    expect((await services.routers.ensure("krt")).path).toBeNull();
  });
});
