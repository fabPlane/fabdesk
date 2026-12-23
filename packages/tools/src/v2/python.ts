/**
 * Programmable engineering tools (`python_info`, `python_exec`, PR 7C).
 *
 * Reuses the managed engineering Python environment (`apps/core/src/engineering-python.ts`)
 * and keeps it distinct from FreeCAD's `cad_python`.
 *
 * Security & parity invariants:
 * - `python_info` is strictly read-only, project-independent, and never installs anything.
 * - `python_exec` runs inside an isolated scratch workspace with a read-only board snapshot,
 *   stripped credentials, blocked network/subprocess access, bounded time/output, and cancellation.
 * - Design changes are never written directly to canonical originals by Python; agents apply
 *   computed edits through ordinary typed MCP tools (`pcb_place`, `pcb_copper`, `schematic_edit`)
 *   under the same permissions, revision checks, and receipts.
 */
import { relative } from "node:path";
import { z } from "zod/v4";
import { locateProject } from "@fabdesk/board-workflow";
import { defineTool, ToolError } from "../registry";
import { ok } from "../tools/common";

export const python_info = defineTool({
  name: "python_info",
  toolset: "core",
  scope: "global",
  title: "Engineering Python info",
  description:
    "Inspect engineering Python interpreter, installed scientific libraries, read-only board snapshot access, isolation guarantees, and missing prerequisites (distinct from FreeCAD cad_python). Never installs anything.",
  inputSchema: {},
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  handler: async (_args, ctx) => {
    const svc = ctx.services.engineeringPython;
    if (!svc) {
      const info = {
        available: false,
        kind: "missing" as const,
        interpreter: null,
        pythonVersion: null,
        libraries: [],
        boardAccess: { readOnlySnapshot: false, liveKicadApi: false },
        isolation: {
          supported: false,
          mode: "unavailable" as const,
          guarantees: [],
          limitations: [
            "Engineering Python service is not configured in this runtime; direct typed MCP tools remain usable.",
          ],
        },
        missingPrerequisites: ["Configure EngineeringPythonService or run `fabpcb python setup`."],
        setupCommand: "fabpcb python setup",
      };
      return ok(
        "Engineering Python is unavailable in this runtime. Direct typed tools (pcb_place, pcb_copper, schematic_edit) remain usable.",
        info,
      );
    }

    const info = await svc.info();
    const readyLibs = info.libraries
      .filter((l) => l.available)
      .map((l) => (l.version ? `${l.name}==${l.version}` : l.name));
    const missingLibs = info.libraries.filter((l) => !l.available).map((l) => l.name);
    const lines = [
      info.available
        ? `Engineering Python (${info.kind}): ${info.interpreter}${info.pythonVersion ? ` (Python ${info.pythonVersion})` : ""}`
        : "Engineering Python: not installed",
      `Isolation: ${info.isolation.mode} (supported=${info.isolation.supported})`,
      readyLibs.length ? `Available libraries: ${readyLibs.join(", ")}` : "Available libraries: stdlib only",
      ...(missingLibs.length ? [`Missing optional libraries: ${missingLibs.join(", ")} (setup: ${info.setupCommand})`] : []),
      ...(info.missingPrerequisites.length ? [`Prerequisites: ${info.missingPrerequisites.join(" | ")}`] : []),
    ];
    return ok(lines.join("\n"), info);
  },
});

export const python_exec = defineTool({
  name: "python_exec",
  toolset: "core",
  scope: "global",
  title: "Engineering Python exec",
  description:
    "Run a custom engineering Python calculation in an isolated workspace with read-only board snapshot (`BOARD_PATH`), `INPUT_DATA`, and `write_result(obj)`. Network, subprocesses, credentials, and writes outside the scratch workspace are blocked. Apply design edits via typed tools (pcb_place, pcb_copper, schematic_edit).",
  inputSchema: {
    code: z.string().min(1).max(65_536),
    project: z.string().min(1).optional(),
    pcb: z.string().min(1).optional(),
    input: z.unknown().optional(),
    timeoutMs: z.number().int().min(500).max(60_000).optional(),
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    const svc = ctx.services.engineeringPython;
    if (!svc) {
      throw new ToolError(
        "Engineering Python execution is unavailable in this runtime. Direct typed tools (pcb_place, pcb_copper, schematic_edit) remain usable.",
        "unavailable",
        { code: "python_unavailable" },
      );
    }

    let projectDir: string | undefined;
    let pcbRel: string | undefined;
    const project = args.project
      ? await ctx.services.projects.resolve(args.project)
      : ctx.project;
    if (args.project && !project) {
      throw new ToolError(`Cannot resolve requested project "${args.project}".`, "not_found");
    }
    if (project) {
      projectDir = project.dir;
      const files = await locateProject(project.dir, args.pcb).catch(() => null);
      if (files?.pcb) {
        pcbRel = relative(project.dir, files.pcb);
      }
    }

    let res: Awaited<ReturnType<typeof svc.exec>>;
    try {
      res = await svc.exec({
        code: args.code,
        ...(projectDir ? { projectDir } : {}),
        ...(pcbRel ? { pcbRel } : {}),
        ...(args.input !== undefined ? { input: args.input } : {}),
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        signal: ctx.signal,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new ToolError(msg, "unavailable", {
        code: /isolation/i.test(msg) ? "isolation_unavailable" : "python_unavailable",
      });
    }

    if (res.cancelled) {
      throw new ToolError("Engineering Python execution cancelled.", "cancelled", {
        code: "cancelled",
        durationMs: res.durationMs,
      });
    }

    const summary = [
      res.ok
        ? `python_exec succeeded in ${res.durationMs} ms`
        : res.timedOut
          ? `python_exec timed out after ${res.durationMs} ms`
          : `python_exec exited with code ${res.exitCode} (${res.durationMs} ms)`,
      ...(res.stdout.trim() ? [`stdout:\n${res.stdout.trim()}`] : []),
      ...(res.stderr.trim() ? [`stderr:\n${res.stderr.trim()}`] : []),
      ...(res.truncated ? ["(output truncated to bounded limit)"] : []),
    ].join("\n");

    return {
      ...ok(summary, res),
      isError: !res.ok,
    };
  },
});

export const v2PythonTools = [python_info, python_exec] as const;
