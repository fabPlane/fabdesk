import { describe, expect, test } from "bun:test";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRegistry, createV2Registry, ToolError } from "../src";
import { contextFactory, mockServices, tempProject } from "./mock-services";

const NIGHTLY = join(import.meta.dir, "../../kicad/test/fixtures/stencil-nightly-metadata.kicad_pcb");

describe("kicad10_compat tools", () => {
  test("report then export writes a copy without touching the original", async () => {
    const project = await tempProject("kicad10-export");
    await cp(NIGHTLY, join(project.dir, "board.kicad_pcb"));
    const original = await readFile(join(project.dir, "board.kicad_pcb"));
    const reg = createV2Registry();
    const factory = contextFactory(mockServices([project]), project);
    const invoke = (name: string, args: Record<string, unknown> = {}) =>
      reg.invoke(name, args, (ref) =>
        factory({
          def: reg.get(name)!,
          projectRef: ref,
          signal: new AbortController().signal,
          progress: () => {},
        }),
      );
    expect(createRegistry().get("kicad10_compat_report")).toBeDefined();
    expect(createRegistry().get("kicad10_compat_export")).toBeDefined();
    const reported = await invoke("kicad10_compat_report");
    expect(reported.isError).toBeFalsy();
    const json = reported.json as {
      reportId: string;
      canExport: boolean;
      newerFormat: boolean;
    };
    expect(json.canExport).toBe(true);
    expect(json.newerFormat).toBe(true);
    expect(reported.text).toContain("report_id:");
    const exported = await invoke("kicad10_compat_export", { report_id: json.reportId });
    expect(exported.isError).toBeFalsy();
    const out = exported.json as { outDir: string; files: string[] };
    expect(out.files.some((path) => path.endsWith("COMPAT-REPORT.md"))).toBe(true);
    expect(await readFile(join(project.dir, "board.kicad_pcb"))).toEqual(original);
    expect(await Bun.file(join(out.outDir, "board.kicad_pcb")).text()).not.toContain("(transform");
  });

  test("a blocked report refuses export", async () => {
    const project = await tempProject("kicad10-blocked");
    await writeFile(
      join(project.dir, "board.kicad_pcb"),
      `(kicad_pcb (version 20260831) (generator "pcbnew") (future_widget (enabled yes)))\n`,
    );
    const reg = createV2Registry();
    const factory = contextFactory(mockServices([project]), project);
    const invoke = (name: string, args: Record<string, unknown> = {}) =>
      reg.invoke(name, args, (ref) =>
        factory({
          def: reg.get(name)!,
          projectRef: ref,
          signal: new AbortController().signal,
          progress: () => {},
        }),
      );
    const reported = await invoke("kicad10_compat_report");
    const json = reported.json as { reportId: string; canExport: boolean };
    expect(json.canExport).toBe(false);
    expect(reported.text).toContain("Do not call kicad10_compat_export");
    await expect(invoke("kicad10_compat_export", { report_id: json.reportId })).rejects.toMatchObject({
      name: "ToolError",
      code: "precondition",
    } satisfies Partial<ToolError>);
  });

  test("tools are whole-project copies, not board-scoped", () => {
    const report = createV2Registry().get("kicad10_compat_report")!;
    const exp = createV2Registry().get("kicad10_compat_export")!;
    expect(report.boardScoped).toBe(false);
    expect(exp.boardScoped).toBe(false);
    expect(report.toolset).toBe("core");
    expect(exp.toolset).toBe("core");
    expect(createRegistry().get("kicad10_compat_report")!.toolset).toBe("export");
  });
});
