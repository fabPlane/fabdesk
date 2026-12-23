import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createV2Registry,
  filterRegistryForAccessMode,
  isToolAllowedInMode,
  makeContext,
  projectOutputRoot,
  ToolError,
  type CoreServices,
} from "@fabdesk/tools";
import { Store } from "./db";
import { ProjectStore } from "./projects";

describe("Step 1.2: Access policy & external KiCad discovery", () => {
  test("review mode filters mutating and localOnly tools and rejects direct execution", async () => {
    const full = createV2Registry({ includeCad: true, includeSim: true });
    const review = filterRegistryForAccessMode(full, "review");

    // Read-only tools survive
    expect(review.get("project_status")).toBeDefined();
    expect(review.get("pcb_inspect")).toBeDefined();
    expect(review.get("schematic_inspect")).toBeDefined();
    expect(review.get("board_check")).toBeDefined();
    expect(review.get("parts_search")).toBeDefined();
    expect(review.get("part_describe")).toBeDefined();

    // Mutating tools are excluded
    expect(review.get("schematic_edit")).toBeUndefined();
    expect(review.get("circuit_build")).toBeUndefined();
    expect(review.get("pcb_place")).toBeUndefined();
    expect(review.get("pcb_copper")).toBeUndefined();
    expect(review.get("board_eco")).toBeUndefined();
    expect(review.get("board_route")).toBeUndefined();

    // Direct call to a mutating tool on the full registry with accessMode="review" is rejected at execution time
    const fakeServices = {} as CoreServices;
    await expect(
      full.invoke(
        "pcb_place",
        { placements: [{ reference: "R1", position: { x: 10, y: 10 } }] },
        () =>
          makeContext({
            services: fakeServices,
            project: null,
            accessMode: "review",
          }),
      ),
    ).rejects.toMatchObject({
      code: "precondition",
      data: { accessMode: "review", tool: "pcb_place" },
    });

    // Every advertised review tool is allowed in review mode and non-localOnly
    for (const def of review.list()) {
      expect(isToolAllowedInMode(def, "review")).toBe(true);
      expect(def.localOnly).not.toBe(true);
    }
  });

  test("ordinary KiCad folder (clean, dirty, PCB-only, multi-board) is discovered with zero source writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "fabdesk-ext-kicad-"));
    const store = Store.open(join(root, "core.db"));
    const projects = new ProjectStore(store.projects, join(root, "projects"), () => {}, {
      watch: false,
      workspaceRootDir: join(root, "workspaces"),
    });
    await projects.init();

    try {
      // 1. PCB-only ordinary folder (read-only mount simulation)
      const pcbOnlyDir = join(root, "pcb-only");
      await Bun.write(join(pcbOnlyDir, "sensor.kicad_pcb"), "(kicad_pcb (version 20240108))");
      await Bun.write(join(pcbOnlyDir, "untracked-notes.md"), "dirty workspace");
      const beforeFiles = (await readdir(pcbOnlyDir)).sort();
      const beforeBytes = await readFile(join(pcbOnlyDir, "sensor.kicad_pcb"), "utf8");

      await chmod(pcbOnlyDir, 0o555);
      const handle = await projects.resolve(pcbOnlyDir);
      expect(handle).not.toBeNull();
      expect(handle!.name).toBe("sensor");
      expect(handle!.externalKicad?.boardPcb).toBe("sensor.kicad_pcb");
      expect(handle!.externalKicad?.boardSch).toBeUndefined();
      // External workspace is strictly outside the source tree
      expect(handle!.workspaceDir).toBeDefined();
      expect(resolve(handle!.workspaceDir!).startsWith(resolve(pcbOnlyDir))).toBe(false);
      expect(projectOutputRoot(handle!, "review")).toBe(handle!.workspaceDir!);

      // Attempting to mutate manifest refuses to write fabdesk.json into source tree
      await expect(handle!.updateManifest({ name: "nope" })).rejects.toBeInstanceOf(ToolError);

      await chmod(pcbOnlyDir, 0o755);
      expect((await readdir(pcbOnlyDir)).sort()).toEqual(beforeFiles);
      expect(await readFile(join(pcbOnlyDir, "sensor.kicad_pcb"), "utf8")).toBe(beforeBytes);

      // 2. Multi-board folder requires explicit board selection
      const multiDir = join(root, "multi-board");
      await Bun.write(join(multiDir, "alpha.kicad_pcb"), "(kicad_pcb (version 20240108))");
      await Bun.write(join(multiDir, "beta.kicad_pcb"), "(kicad_pcb (version 20240108))");
      await expect(projects.resolve(multiDir)).rejects.toMatchObject({
        code: "precondition",
        data: { availableBoards: ["alpha", "beta"] },
      });

      const beta = await projects.resolve(multiDir, { boardName: "beta" });
      expect(beta).not.toBeNull();
      expect(beta!.name).toBe("beta");
      expect(beta!.externalKicad?.boardPcb).toBe("beta.kicad_pcb");
    } finally {
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("a multi-board review renders only the selected board into a private workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "fabdesk-review-render-"));
  const source = join(root, "source");
  const store = Store.open(join(root, "test.db"));
  const projects = new ProjectStore(store.projects, join(root, "projects"), () => {}, {
    watch: false,
    workspaceRootDir: join(root, "workspace"),
  });
  try {
    await projects.init();
    await Bun.write(join(source, "board.kicad_pcb"), "wrong board");
    await Bun.write(join(source, "sensor.kicad_pcb"), "selected board");
    const project = await projects.resolve(join(source, "sensor.kicad_pcb"));
    expect(project?.name).toBe("sensor");
    let rendered = "";
    const services = {
      kicad: {
        resolveCli: async () => ({}),
        prepareModels: async () => ({ warnings: [] }),
        renderPng: async (_cli: unknown, opts: { board: string; output: string }) => {
          expect(await readFile(opts.board, "utf8")).toBe("selected board");
          rendered = opts.output;
          await Bun.write(rendered, "png");
        },
      },
    } as unknown as CoreServices;
    const registry = createV2Registry();
    const factory = async () => makeContext({ project, services, accessMode: "review" });
    await registry.invoke("render_view", { kind: "3d", inlineImage: false }, factory);
    expect(rendered.startsWith(project!.workspaceDir!)).toBe(true);
    expect(await readFile(rendered, "utf8")).toBe("png");
    await expect(
      registry.invoke("render_view", { kind: "publish" }, factory),
    ).rejects.toMatchObject({ code: "precondition" });
    expect((await readdir(source)).sort()).toEqual(["board.kicad_pcb", "sensor.kicad_pcb"]);
  } finally {
    projects.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
});
