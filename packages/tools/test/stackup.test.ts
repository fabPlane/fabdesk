import { describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BOARD_GEOMETRY_PATH, BOARD_STACKUP_PATH, BoardGeometry, BoardStackup } from "@fabdesk/protocol";
import { createV2Registry } from "../src/v2/index";
import { contextFactory, mockServices, tempProject } from "./mock-services";

describe("high-layer stackup tools", () => {
  test("creates, validates, and reports KiCad compatibility for 160 layers", async () => {
    const project = await tempProject("stackup-160");
    await writeFile(join(project.dir, "board.kicad_pcb"), `(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)))`);
    try {
      const services = mockServices([project]);
      const registry = createV2Registry();
      const factory = contextFactory(services, project);
      const run = (name: string, args: Record<string, unknown>) =>
        registry.invoke(name, args, (ref) =>
          factory({ def: registry.get(name)!, projectRef: ref, signal: new AbortController().signal, progress: () => {} }),
        );

      const created = await run("stackup_edit", { action: "set", layers: 160 });
      expect(created.text).toContain("160 copper layers");
      const saved = BoardStackup.parse(JSON.parse(await readFile(join(project.dir, BOARD_STACKUP_PATH), "utf8")));
      expect(saved.copper).toHaveLength(160);
      expect(project.manifest().board.layers).toBe(160);
      expect(await readFile(join(project.dir, BOARD_GEOMETRY_PATH), "utf8").catch(() => null)).toBeNull();

      const compat = await run("stackup_edit", { action: "kicad_compat" });
      const json = compat.json as { compatibility: { kicadCompatible: boolean; omitted: unknown[]; projected: unknown[] } };
      expect(json.compatibility.kicadCompatible).toBe(false);
      expect(json.compatibility.omitted).toHaveLength(128);
      expect(json.compatibility.projected).toHaveLength(32);

      const checked = await run("stackup_edit", { action: "validate" });
      expect((checked.json as { ok: boolean }).ok).toBe(true);
    } finally {
      await rm(project.dir, { recursive: true, force: true });
    }
  });

  test("regression: 4-layer set stays 1:1 with KiCad names", async () => {
    const project = await tempProject("stackup-4");
    await writeFile(join(project.dir, "board.kicad_pcb"), `(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)))`);
    try {
      const services = mockServices([project]);
      const registry = createV2Registry();
      const factory = contextFactory(services, project);
      const run = (name: string, args: Record<string, unknown>) =>
        registry.invoke(name, args, (ref) =>
          factory({ def: registry.get(name)!, projectRef: ref, signal: new AbortController().signal, progress: () => {} }),
        );
      await run("stackup_edit", { action: "set", layers: 4 });
      const saved = BoardStackup.parse(JSON.parse(await readFile(join(project.dir, BOARD_STACKUP_PATH), "utf8")));
      expect(saved.copper.map((layer) => layer.kicadName)).toEqual(["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"]);
      await run("stackup_edit", { action: "set", roles: "SGPS" });
      const roles = BoardStackup.parse(JSON.parse(await readFile(join(project.dir, BOARD_STACKUP_PATH), "utf8")));
      expect(roles.copper.map((layer) => layer.role)).toEqual(["signal", "ground", "power", "signal"]);
      const compat = await run("stackup_edit", { action: "kicad_compat" });
      expect((compat.json as { compatibility: { kicadCompatible: boolean } }).compatibility.kicadCompatible).toBe(true);
    } finally {
      await rm(project.dir, { recursive: true, force: true });
    }
  });

  test("coil_generate from a natural-language request writes plated transitions", async () => {
    const project = await tempProject("coil");
    await writeFile(join(project.dir, "board.kicad_pcb"), `(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)))`);
    try {
      const services = mockServices([project]);
      const registry = createV2Registry();
      const factory = contextFactory(services, project);
      const run = (name: string, args: Record<string, unknown>) =>
        registry.invoke(name, args, (ref) =>
          factory({ def: registry.get(name)!, projectRef: ref, signal: new AbortController().signal, progress: () => {} }),
        );
      await run("stackup_edit", { action: "set", layers: 6 });
      const coil = await run("coil_generate", { request: "8-turn 4-layer planar transformer with 0.2mm trace width" });
      expect(coil.text).toContain("transformer");
      const geometry = BoardGeometry.parse(JSON.parse(await readFile(join(project.dir, BOARD_GEOMETRY_PATH), "utf8")));
      expect(geometry.traces.length).toBeGreaterThan(0);
      expect(geometry.vias.every((via) => via.plated)).toBe(true);
      expect(geometry.pads.length).toBeGreaterThanOrEqual(4);
    } finally {
      await rm(project.dir, { recursive: true, force: true });
    }
  });

  test("board_export gerbers writes every copper layer for a 160-layer native board", async () => {
    const project = await tempProject("cam-160");
    await writeFile(join(project.dir, "board.kicad_pcb"), `(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)))`);
    try {
      const services = mockServices([project]);
      const registry = createV2Registry();
      const factory = contextFactory(services, project);
      const run = (name: string, args: Record<string, unknown>) =>
        registry.invoke(name, args, (ref) =>
          factory({ def: registry.get(name)!, projectRef: ref, signal: new AbortController().signal, progress: () => {} }),
        );
      await run("stackup_edit", { action: "set", layers: 160 });
      await run("coil_generate", { kind: "coil", turns: 2, widthMm: 0.2, spacingMm: 0.2 });
      const exported = await run("board_export", { target: "gerbers" });
      const json = exported.json as { native?: boolean; compatibility?: { omitted: unknown[] }; files: string[] };
      expect(json.native).toBe(true);
      expect(json.compatibility?.omitted).toHaveLength(128);
      const gerbers = json.files.filter((file) => file.endsWith(".gbr"));
      expect(gerbers.length).toBeGreaterThanOrEqual(160);
      const inner = await readFile(join(project.dir, "exports/gerbers/board-In100_Cu.gbr"), "utf8");
      expect(inner).toContain("%MOMM*%");
      const drills = json.files.filter((file) => file.endsWith(".drl"));
      expect(drills.some((file) => file.includes("PTH-L"))).toBe(true);
      const drill = await readFile(join(project.dir, drills[0]!), "utf8");
      expect(drill).toContain("M48");
    } finally {
      await rm(project.dir, { recursive: true, force: true });
    }
  });

  test("2-layer KiCad boards without native geometry still use the KiCad Gerber path", async () => {
    const project = await tempProject("cam-2");
    try {
      await mkdir(project.dir, { recursive: true });
      await writeFile(join(project.dir, "board.kicad_pcb"), `(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)))`);
      const services = mockServices([project]);
      const registry = createV2Registry();
      const factory = contextFactory(services, project);
      const run = () =>
        registry.invoke("board_export", { target: "gerbers" }, (ref) =>
          factory({ def: registry.get("board_export")!, projectRef: ref, signal: new AbortController().signal, progress: () => {} }),
        );
      const exported = await run();
      const json = exported.json as { native?: boolean; files: string[] };
      expect(json.native).toBeUndefined();
      expect(exported.text).toContain("refilled-zone Gerber");
    } finally {
      await rm(project.dir, { recursive: true, force: true });
    }
  });

  test("coil geometry on a 4-layer KiCad board uses native Gerbers so the winding is not dropped", async () => {
    const project = await tempProject("cam-4-coil");
    await writeFile(join(project.dir, "board.kicad_pcb"), `(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)))`);
    try {
      const services = mockServices([project]);
      const registry = createV2Registry();
      const factory = contextFactory(services, project);
      const run = (name: string, args: Record<string, unknown>) =>
        registry.invoke(name, args, (ref) =>
          factory({ def: registry.get(name)!, projectRef: ref, signal: new AbortController().signal, progress: () => {} }),
        );
      await run("stackup_edit", { action: "set", layers: 4 });
      await run("coil_generate", { kind: "coil", turns: 2, widthMm: 0.2, spacingMm: 0.2 });
      const exported = await run("board_export", { target: "gerbers" });
      const json = exported.json as { native?: boolean; files: string[] };
      expect(json.native).toBe(true);
      expect(json.files.some((file) => file.endsWith(".gbr"))).toBe(true);
    } finally {
      await rm(project.dir, { recursive: true, force: true });
    }
  });

  test("160-layer KiCad board without native geometry refuses Gerber export instead of dropping layers", async () => {
    const project = await tempProject("cam-160-blank");
    await writeFile(join(project.dir, "board.kicad_pcb"), `(kicad_pcb (layers (0 "F.Cu" signal) (31 "B.Cu" signal)))`);
    try {
      const services = mockServices([project]);
      const registry = createV2Registry();
      const factory = contextFactory(services, project);
      const run = (name: string, args: Record<string, unknown>) =>
        registry.invoke(name, args, (ref) =>
          factory({ def: registry.get(name)!, projectRef: ref, signal: new AbortController().signal, progress: () => {} }),
        );
      await run("stackup_edit", { action: "set", layers: 160 });
      await expect(run("board_export", { target: "gerbers" })).rejects.toThrow(/not dropped/);
    } finally {
      await rm(project.dir, { recursive: true, force: true });
    }
  });
});
