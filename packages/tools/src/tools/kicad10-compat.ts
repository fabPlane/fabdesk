import { randomUUID } from "node:crypto";
import { z } from "zod/v4";
import {
  analyzeKicad10Compat,
  assertKicad10ReportFresh,
  formatKicad10CompatText,
  Kicad10ReportStaleError,
  loadKicad10CompatReport,
  prepareKicad10CompatReport,
  saveKicad10CompatReport,
  writeKicad10Export,
} from "@fabdesk/kicad";
import { ToolError, defineTool } from "../registry";
import { ok } from "./common";

export const kicad10_compat_report = defineTool({
  name: "kicad10_compat_report",
  boardScoped: false,
  toolset: "export",
  title: "KiCad 10 compatibility report",
  description:
    "Generate a KiCad 10 compatibility report for the current project without writing an export. Lists what KiCad 10 can keep, convert, lose, or cannot represent, and warns when the project uses a newer format. Returns report_id consumed by kicad10_compat_export. Does not modify original project files.",
  inputSchema: {},
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  handler: async (_args, ctx) => {
    const project = ctx.requireProject();
    const { report } = await prepareKicad10CompatReport(project.dir);
    const reportId = randomUUID();
    await saveKicad10CompatReport(project.dir, report, reportId);
    const text = [
      formatKicad10CompatText(report),
      "",
      `report_id: ${reportId}`,
      report.canExport
        ? "If the user accepts this report, call kicad10_compat_export with this report_id. Do not export without acceptance. If the project files change, generate a new report."
        : "Do not call kicad10_compat_export: a construct cannot be converted safely.",
    ].join("\n");
    return ok(text, {
      reportId,
      report,
      canExport: report.canExport,
      newerFormat: report.newerFormat,
    });
  },
});

export const kicad10_compat_export = defineTool({
  name: "kicad10_compat_export",
  boardScoped: false,
  toolset: "export",
  title: "Export KiCad 10 copy",
  description:
    "Write a separate KiCad 10 copy of the current project into a new exports/kicad10/ folder. Requires report_id from kicad10_compat_report for the current project files. Refuses a stale, missing, or blocked report. Never modifies original project files.",
  inputSchema: {
    report_id: z
      .string()
      .uuid()
      .describe("report_id returned by kicad10_compat_report matching the current project files"),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: false,
  },
  handler: async ({ report_id: reportId }, ctx) => {
    const project = ctx.requireProject();
    const stored = await loadKicad10CompatReport(project.dir, reportId);
    if (!stored)
      throw new ToolError(
        "Unknown or invalid report_id. Call kicad10_compat_report and accept that report before exporting.",
        "precondition",
      );
    if (!stored.report.canExport)
      throw new ToolError(
        "The accepted report marked a construct that cannot be converted safely. Export was not written.",
        "precondition",
      );
    let files;
    try {
      files = await assertKicad10ReportFresh(project.dir, stored);
    } catch (error) {
      if (error instanceof Kicad10ReportStaleError) throw new ToolError(error.message, "precondition");
      throw error;
    }
    const { converted, report } = await analyzeKicad10Compat(files);
    if (!report.canExport)
      throw new ToolError("A construct cannot be converted safely. Export was not written.", "precondition");
    ctx.progress(0.4, "writing KiCad 10 copy");
    const { outDir, files: written } = await writeKicad10Export({
      projectDir: project.dir,
      converted,
      report,
    });
    ctx.progress(1, "done");
    return ok(
      `Wrote a KiCad 10 copy to ${outDir}. Original project files were not modified.\n${written.map((path) => `- ${path}`).join("\n")}`,
      { path: outDir, outDir, files: written, reportId, report },
    );
  },
});
