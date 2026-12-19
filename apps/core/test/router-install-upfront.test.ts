import { expect, test, spyOn } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../src/bus";
import { ProjectStore } from "../src/projects";
import { createServices } from "../src/services";
import { openServerTestStore } from "./serve-fixture";

test("server test settings prevent real registry background downloads", async () => {
  const home = await mkdtemp(join(tmpdir(), "fabdesk-router-test-"));
  const store = openServerTestStore(join(home, "fabdesk.db"));
  const bus = new EventBus();
  const projects = new ProjectStore(store.projects, join(home, "projects"), e => bus.emit(e), { watch: false });
  const services = await createServices({ version: "test", channel: "internal", settings: () => store.settings.get(), projects, bus, routeRuns: store.routeRuns, principal: () => null, home });
  // This is the production service builder, not mockServices. Fail immediately if it reaches a download.
  const network = spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("unexpected engine download"); });
  try {
    expect(store.settings.get().autoInstallEngines).toBe(false);
    expect(services.routers!.startBackground!("krt")).toBeNull();
    expect((await services.routers!.ensure("krt")).path).toBeNull();
    expect(network).not.toHaveBeenCalled();
    expect(existsSync(join(home, "routers", "krt"))).toBe(false);
  } finally {
    network.mockRestore();
    await services.dispose();
    store.close();
    await rm(home, { recursive: true, force: true });
  }
});
