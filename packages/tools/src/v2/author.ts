/**
 * Fabdesk v2 authoring tools: `schematic_edit`, `circuit_build`, and `pcb_update_from_schematic`.
 * Equal first-class authoring choice between native schematic editing and JSON netlist compilation.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod/v4";
import { NetlistFile } from "@fabdesk/protocol";
import { PROJECT_FILES, exists, jailPath, writeAtomic } from "../fs";
import { buildUnsavedLiveEditsGuard, runMutationTransaction, withMutationReceipt } from "../mutation-kernel";
import { defineTool, mutationInputObject, ToolError } from "../registry";
import { buildBoardSpec, checkBoardLayers, describeViolation, escapedNetNames } from "../tools/core";
import { COMPILER_SOURCE_GUIDE, formatCompilerSourceHelp } from "../tools/compiler-source-guide";
import { pinLines } from "./pin-checks";
import { insertion, previewInsertions } from "./mating";
import { savedXml } from "./schematic-paths";
import { inspectSavedHierarchy, ok, p, writeReport } from "../tools/common";

const Point = mutationInputObject({
  x: z.number().finite().describe("Schematic X coordinate in millimetres"),
  y: z.number().finite().describe("Schematic Y coordinate in millimetres"),
});

export const schematic_edit = defineTool({
  name: "schematic_edit",
  toolset: "core",
  title: "Edit native schematic",
  description:
    "Apply an atomic undoable edit batch directly to board.kicad_sch (symbols, multi-unit parts, symbol updates, pin-stub connections, wires, local/global labels, junctions, no-connects, notes, deletions). Optionally register project-local .kicad_sym/.pretty libraries first.",
  inputSchema: {
    sheet: z
      .string()
      .min(1)
      .optional()
      .describe("Target sheet identity, hierarchy path, name, or filename (default root)."),
    moveConnected: z
      .boolean()
      .optional()
      .describe(
        "Stretch wire endpoints for position-only symbol updates and verify pin connectivity.",
      ),
    cleanup: z
      .boolean()
      .optional()
      .describe("Remove duplicate wires on this sheet, preserving net membership. Use alone."),
    buses: z
      .array(mutationInputObject({ start: Point, end: Point }))
      .max(200)
      .optional(),
    busEntries: z
      .array(mutationInputObject({ position: Point, size: Point }))
      .max(200)
      .optional(),
    hierarchicalLabels: z
      .array(mutationInputObject({ text: z.string().min(1), position: Point }))
      .max(200)
      .optional(),
    sheets: z
      .array(
        mutationInputObject({
          name: z.string().min(1),
          filename: z.string().regex(/^[a-zA-Z0-9_-]+\.kicad_sch$/),
          position: Point,
          size: mutationInputObject({ x: z.number().positive(), y: z.number().positive() }),
        }),
      )
      .max(20)
      .optional(),
    registerLibraries: z
      .array(
        mutationInputObject({
          kind: z.enum(["symbol", "footprint"]),
          nickname: z.string().min(1).max(200),
          path: z.string().min(1).describe("Project-relative .kicad_sym file or .pretty directory"),
        }),
      )
      .max(20)
      .optional(),
    symbols: z
      .array(
        mutationInputObject({
          libId: z.string().min(3).describe("Exact KiCad symbol ID, e.g. Device:R"),
          reference: z.string().min(1),
          value: z.string(),
          footprint: z.union([z.literal(""), z.string().min(3)]).optional(),
          position: Point,
          unit: z.number().int().positive().optional(),
          bodyStyle: z.number().int().positive().optional(),
          rotation: z
            .union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)])
            .default(0),
          mirrorX: z.boolean().default(false),
          mirrorY: z.boolean().default(false),
          fields: z.record(z.string(), z.string()).optional(),
        }),
      )
      .max(200)
      .default([]),
    symbolUpdates: z
      .array(
        mutationInputObject({
          reference: z.string().min(1),
          unit: z.number().int().positive().optional(),
          newReference: z.string().min(1).optional(),
          position: Point.optional(),
          rotation: z
            .union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)])
            .optional(),
          mirrorX: z.boolean().optional(),
          mirrorY: z.boolean().optional(),
          value: z.string().optional(),
          footprint: z.union([z.literal(""), z.string().min(3)]).optional(),
          fields: z.record(z.string(), z.string()).optional(),
        }),
      )
      .max(200)
      .default([]),
    connections: z
      .array(
        mutationInputObject({
          name: z.string().min(1).describe("Electrical net name"),
          nodes: z
            .array(mutationInputObject({ reference: z.string().min(1), pin: z.string().min(1) }))
            .min(1),
          label: z.enum(["local", "global", "none"]).default("local"),
        }).refine((conn) => conn.label !== "none" || conn.nodes.length >= 2, {
          message: "direct wire connections (label='none') require at least two nodes",
          path: ["nodes"],
        }),
      )
      .max(500)
      .default([]),
    wires: z
      .array(mutationInputObject({ start: Point, end: Point }))
      .max(1000)
      .default([]),
    localLabels: z
      .array(mutationInputObject({ text: z.string().min(1), position: Point }))
      .max(500)
      .default([]),
    globalLabels: z
      .array(mutationInputObject({ text: z.string().min(1), position: Point }))
      .max(500)
      .default([]),
    junctions: z.array(Point).max(1000).default([]),
    noConnects: z.array(Point).max(1000).default([]),
    texts: z
      .array(mutationInputObject({ text: z.string().min(1), position: Point }))
      .max(200)
      .default([]),
    deleteItemIds: z.array(z.string().min(1)).max(1000).default([]),
    save: z.boolean().default(true),
    expectedRevision: z.string().min(1).optional(),
    idempotencyKey: z.string().min(1).max(200).optional(),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
    idempotentHint: false,
  },
  handler: async ({ registerLibraries, expectedRevision, idempotencyKey, ...edit }, ctx) => {
    const project = ctx.requireProject();
    if (edit.moveConnected || edit.cleanup) {
      if (
        !edit.save ||
        registerLibraries?.length ||
        (edit.moveConnected && edit.cleanup) ||
        Object.entries(edit).some(
          ([k, v]) => Array.isArray(v) && v.length && k !== "symbolUpdates",
        ) ||
        (edit.cleanup
          ? edit.symbolUpdates.length
          : !edit.symbolUpdates.length ||
            edit.symbolUpdates.some(
              (u) =>
                !u.position ||
                Object.keys(u).some((k) => !["position", "reference", "unit"].includes(k)),
            ))
      )
        throw new ToolError(
          "Use cleanup alone or moveConnected with position-only updates and save=true.",
          "invalid_args",
        );
    }
    if (!edit.save && (idempotencyKey || expectedRevision || registerLibraries?.length))
      throw new ToolError(
        "Library registration, file revision and idempotency guarantees require save=true.",
        "invalid_args",
      );
    const runEditInDir = async (
      targetDir: string,
      markLibraryWrite?: (path: "sym-lib-table" | "fp-lib-table") => Promise<void>,
    ) => {
      const registered: Array<{ kind: "symbol" | "footprint"; nickname: string; uri: string }> =
        [];
      if (registerLibraries?.length) {
        if (!ctx.services.design.registerLibrary) {
          throw new ToolError(
            "Project library registration is unavailable in this runtime.",
            "unavailable",
          );
        }
        for (const lib of registerLibraries) {
          const res = await ctx.services.design.registerLibrary(
            targetDir,
            lib.kind,
            lib.nickname,
            lib.path,
          );
          if (markLibraryWrite) {
            await markLibraryWrite(lib.kind === "symbol" ? "sym-lib-table" : "fp-lib-table");
          }
          registered.push({ kind: lib.kind, nickname: res.nickname, uri: res.uri });
        }
      }
      const reported = await ctx.services.design.schematicEdit(targetDir, edit);
      return { reported, registered };
    };
    const receipt = await runMutationTransaction({
      liveOnly: !edit.save,
      project,
      accessMode: ctx.accessMode,
      operation: "schematic_edit",
      target: edit.sheet ?? "board.kicad_sch",
      ownerSessionId: ctx.session?.id ?? null,
      ownerRuntimeId: ctx.services.runtimeId ?? null,
      ownerRuntimeMode: ctx.services.runtimeMode ?? null,
      normalizedArgs: { registerLibraries: registerLibraries ?? [], edit },
      ...(expectedRevision ? { expectedRevision } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(edit.save
        ? (() => {
            const guard = buildUnsavedLiveEditsGuard(ctx, project, "schematic_edit");
            return {
              ...(guard ? { assertNoUnsavedLiveEdits: guard } : {}),
              stage: async (_beforeRev, stagedProject) => runEditInDir(stagedProject.dir),
              ...(typeof ctx.services.design?.release === "function"
                ? { releaseStageSession: (dir: string) => ctx.services.design.release(dir) }
                : {}),
            };
          })()
        : {
            apply: async (_beforeRev, markLibraryWrite) =>
              runEditInDir(project.dir, markLibraryWrite),
          }),
    });
    const { reported, registered } = receipt.result;
    const libLine = registered.length
      ? `Registered ${registered.length} library(ies): ${registered.map((l) => l.nickname).join(", ")}.\n`
      : "";
    const replayTag = receipt.replayed ? " [replayed]" : "";
    return ok(
      `${libLine}Schematic revision ${reported.revision}${replayTag}: created ${reported.created.symbols} symbols, ${reported.created.wires} wires, ${reported.created.buses ?? 0} buses, ${reported.created.busEntries ?? 0} bus entries, ${reported.created.sheets ?? 0} sheets, ${reported.created.hierarchicalLabels ?? 0} hierarchical labels, ${reported.created.localLabels} local/${reported.created.globalLabels} global labels, ${reported.created.junctions} junctions, ${reported.created.noConnects} no-connects, ${reported.created.texts} notes; updated ${reported.updated.symbols}; deleted ${reported.deleted}; ${reported.saved ? "saved" : "unsaved"}.`,
      {
        ...reported,
        ...(registered.length ? { registeredLibraries: registered } : {}),
        receipt: {
          kind: receipt.kind,
          idempotencyKey: receipt.idempotencyKey,
          baseRevision: receipt.baseRevision,
          resultRevision: receipt.resultRevision,
          currentHead: receipt.currentHead,
          replayed: receipt.replayed,
          verifiedDelta: receipt.verifiedDelta,
          writeSet: receipt.writeSet,
          expiresAt: receipt.expiresAt,
        },
      },
    );
  },
});

export const circuit_build = defineTool({
  name: "circuit_build",
  toolset: "core",
  title: "Build or validate netlist JSON circuit",
  description:
    "Compile circuit.netlist.json (or an inline `source` NetlistFile object, which is saved to `entrypoint` before compiling) into board.kicad_sch and board.kicad_pcb. Set powerDriven=true only on nets requiring a PWR_FLAG. Checks resolved symbol prefixes and pin numbers. Supports components, nets, noConnects, board outline/layers/rules/placements, and custom libraries. Equal alternative to schematic_edit. Set validateOnly=true for schema and symbol validation without compiling, or showSchema=true to inspect an example.",
  inputSchema: {
    source: NetlistFile.optional().describe(
      "Optional inline netlist JSON object; when provided, it is written to `entrypoint` (default circuit.netlist.json) before validating/compiling.",
    ),
    entrypoint: z.string().min(1).optional().describe("Project-relative netlist JSON path (default circuit.netlist.json)."),
    rebuild: z.enum(["preserve", "clean"]).default("preserve"),
    fresh: z.boolean().optional().describe("Discard existing board outline/placement/copper and rebuild from scratch."),
    validateOnly: z.boolean().default(false).describe("Validate netlist structure, references and resolved pins without compiling."),
    showSchema: z.boolean().default(false).describe("Return the circuit.netlist.json schema and minimal example."),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
    idempotentHint: false,
  },
  longRunning: true,
  handler: async ({ source, entrypoint, rebuild, fresh, validateOnly, showSchema }, ctx) => {
    if (showSchema) {
      const example = {
        netlist: {
          components: [
            {
              ref: "R1",
              value: "1k",
              footprint: "Resistor_SMD:R_0603_1608Metric",
              libSource: { lib: "Device", part: "R" },
              fields: { LCSC: "C21190" },
            },
          ],
          nets: [{ name: "SIG", nodes: [{ ref: "R1", pin: "1" }, { ref: "R1", pin: "2" }] }],
          noConnects: [],
        },
        board: {
          widthMm: 30,
          heightMm: 20,
          copperLayers: 2,
          rules: { trackWidthMm: 0.2, clearanceMm: 0.15, viaDiameterMm: 0.6, viaDrillMm: 0.3 },
        },
      };
      return ok(formatCompilerSourceHelp(COMPILER_SOURCE_GUIDE), {
        schema: z.toJSONSchema(NetlistFile, { io: "input", unrepresentable: "any" }),
        example,
        toolInput: { source: example, validateOnly: true },
      });
    }

    const project = ctx.requireProject();
    const relEntry = entrypoint ?? PROJECT_FILES.netlistJson;
    const absEntry = await jailPath(project.dir, relEntry);
    const hasEntry = source !== undefined || (await exists(absEntry));

    if (!hasEntry) {
      const [hasPcb, hasSch] = await Promise.all([
        exists(p(project, PROJECT_FILES.boardPcb)),
        exists(p(project, PROJECT_FILES.boardSch)),
      ]);
      const nativeHint =
        hasPcb || hasSch
          ? `This project already has native KiCad files (${[hasSch && "board.kicad_sch", hasPcb && "board.kicad_pcb"].filter(Boolean).join(", ")}) and no ${relEntry}. Edit them directly with schematic_edit, pcb_place, pcb_copper, board_eco, or board_route — or write/pass ${relEntry} if you intentionally want netlist compilation.\n\n`
          : `No ${relEntry} exists yet. Create ${relEntry} (or pass the \`source\` object directly to circuit_build) to generate board.kicad_sch and board.kicad_pcb, or author the schematic directly with schematic_edit.\n\n`;
      return {
        ...ok(`${nativeHint}${formatCompilerSourceHelp(COMPILER_SOURCE_GUIDE)}`, {
          ok: false,
          missingEntrypoint: relEntry,
          hasNativeFiles: hasPcb || hasSch,
          sourceGuide: COMPILER_SOURCE_GUIDE,
        }),
        isError: true,
      };
    }

    let rawJson: unknown;
    if (source !== undefined) {
      rawJson = source;
    } else {
      try {
        rawJson = JSON.parse(await readFile(absEntry, "utf8"));
      } catch (error) {
        return {
          ...ok(`Invalid JSON in ${relEntry}: ${error instanceof Error ? error.message : String(error)}`, {
            ok: false,
            valid: false,
            issues: [`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`],
          }),
          isError: true,
        };
      }
    }

    const parsed = NetlistFile.safeParse(rawJson);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
      return {
        ...ok(`Schema validation failed for ${relEntry}:\n- ${issues.slice(0, 20).join("\n- ")}`, {
          ok: false,
          valid: false,
          issues,
        }),
        isError: true,
      };
    }

    const file = parsed.data;
    const issues: string[] = [];
    const refs = new Set<string>();
    const nets = new Set<string>();
    const pinToNet = new Map<string, string>();
    for (const c of file.netlist.components) {
      if (refs.has(c.ref)) issues.push(`duplicate component reference ${c.ref}`);
      refs.add(c.ref);
    }
    for (const n of file.netlist.nets) {
      if (nets.has(n.name)) issues.push(`duplicate net ${n.name}`);
      nets.add(n.name);
      for (const node of n.nodes) {
        if (!refs.has(node.ref)) issues.push(`net ${n.name} references unknown component ${node.ref}`);
        const key = `${node.ref}:${node.pin}`;
        const prevNet = pinToNet.get(key);
        if (prevNet !== undefined) {
          issues.push(
            prevNet === n.name
              ? `pin ${key} appears multiple times on net ${n.name}`
              : `pin ${key} appears on multiple nets (${prevNet} and ${n.name})`,
          );
        } else {
          pinToNet.set(key, n.name);
        }
      }
    }
    for (const nc of file.netlist.noConnects ?? []) {
      if (!refs.has(nc.ref)) {
        issues.push(`noConnect references unknown component ${nc.ref}`);
        continue;
      }
      const key = `${nc.ref}:${nc.pin}`;
      const netName = pinToNet.get(key);
      if (netName !== undefined) {
        issues.push(`pin ${key} is both on net ${netName} and in noConnects`);
      }
    }

    // Resolve each distinct part once concurrently, including project table overrides.
    const symbols = new Map<string, Awaited<ReturnType<typeof ctx.services.design.describePart>>>();
    const pins = new Map<string, Set<string>>();
    const inline = new Map(file.libraries?.filter((l) => l.kind === "symbol").map((l) => [l.nickname, l.uri]));
    const distinctSources = new Map<string, { lib: string; part: string }>();
    for (const { libSource: src } of file.netlist.components) {
      if (!src) continue;
      const id = `${src.lib}:${src.part}`;
      if (!distinctSources.has(id)) distinctSources.set(id, src);
    }
    const resolved = await Promise.all(
      [...distinctSources.entries()].map(async ([id, src]) => {
        const inlineUri = inline.get(src.lib);
        // Skip pre-compile local-file description when an inline library URI uses an external
        // absolute path or non-KIPRJMOD KiCad env var; let the bridge compiler resolve it.
        if (
          inlineUri !== undefined &&
          (/^\$\{(?!KIPRJMOD\})/.test(inlineUri) || isAbsolute(inlineUri) || /^[a-zA-Z]:[\\/]/.test(inlineUri))
        ) {
          return { id, symbol: null, error: null as string | null };
        }
        try {
          const symbol = await ctx.services.design.describePart("symbol", id, project.dir, inlineUri);
          return { id, symbol, error: null as string | null };
        } catch (error) {
          return { id, symbol: null, error: error instanceof Error ? error.message : String(error) };
        }
      }),
    );
    for (const entry of resolved) {
      if (entry.symbol) symbols.set(entry.id, entry.symbol);
      else if (entry.error) issues.push(`${entry.id}: ${entry.error}`);
    }
    for (const { ref, libSource: src } of file.netlist.components) {
      if (!src) continue;
      const id = `${src.lib}:${src.part}`;
      const symbol = symbols.get(id);
      if (!symbol) continue;
      const prefix = symbol.referencePrefix?.match(/^[^0-9?]+/)?.[0];
      // The compiler normalizes virtual power/flag references (`#PWR`, `#FLG`, etc.) itself.
      if (prefix && !prefix.startsWith("#") && ref.match(/^[^0-9?]+/)?.[0] !== prefix)
        issues.push(`symbol_reference_mismatch: ${ref} uses ${id} which requires prefix ${prefix}`);
      if (symbol.pins) pins.set(ref, new Set(symbol.pins.map((pin) => pin.number)));
    }
    for (const { ref, pin } of [...file.netlist.nets.flatMap(n => n.nodes), ...(file.netlist.noConnects ?? [])]) {
      if (pins.get(ref)?.has(pin) === false) issues.push(ref + ": unknown pin " + pin);
    }

    const board = await buildBoardSpec(project);
    const rules = board?.rules ?? file.board?.rules;
    const writesRules = Boolean(rules && Object.values(rules).some((v) => v !== undefined));
    const escaped = escapedNetNames(file);
    if (escaped.length && writesRules) {
      issues.push(
        `net names contain "{" or "}" which cannot be saved when board rules are set: ${escaped.join(", ")}. Replace "/" or braces with "_".`,
      );
    }

    if (issues.length || validateOnly) {
      return {
        ...ok(
          issues.length
            ? `Netlist validation failed (${issues.length} issue(s)):\n- ${issues.slice(0, 20).join("\n- ")}`
            : `Netlist ${relEntry} is structurally valid (${refs.size} components, ${nets.size} nets).`,
          { valid: !issues.length, issues, components: refs.size, nets: nets.size },
        ),
        isError: issues.length > 0,
      };
    }

    if (source !== undefined) {
      await writeAtomic(absEntry, `${JSON.stringify(source, null, 2)}\n`);
    }

    ctx.progress(0.1, "compiling netlist");
    const result = await ctx.services.design.build({
      projectDir: project.dir,
      ...(entrypoint ? { entrypoint } : {}),
      ...(board ? { board } : {}),
      rebuild,
      ...(fresh !== undefined ? { fresh } : {}),
      signal: ctx.signal,
      progress: (fraction, note) => ctx.progress(0.1 + fraction * 0.85, note),
    });

    const layerCheck = checkBoardLayers(project.manifest().board.layers, result.copperLayers);
    const warnings = [
      ...result.warnings,
      ...(escaped.length && !writesRules
        ? [{ type: "net_name_escape", file: relEntry, message: `Net names contain braces (${escaped.join(", ")}); avoid if adding board.rules.` }]
        : []),
      ...(layerCheck.warning ? [layerCheck.warning] : []),
    ];

    // When the bridge rejects a generated schematic for ERC errors, its summary often omits which
    // component/pin failed ("Pin not connected"). Run kicad-cli ERC on the preserved rejected
    // schematic so the agent sees exact component refs, pin numbers, and coordinates immediately.
    let rejectedErcDetails: string[] = [];
    if (
      !result.ok &&
      result.rejectedSchematicPath &&
      result.errors.some((e) => e.type === "erc_errors")
    ) {
      const rejectedAbs = isAbsolute(result.rejectedSchematicPath)
        ? result.rejectedSchematicPath
        : await jailPath(project.dir, result.rejectedSchematicPath).catch(() => null);
      if (rejectedAbs && (await exists(rejectedAbs))) {
        const cli = await ctx.services.kicad.resolveCli(ctx.signal).catch(() => null);
        if (cli) {
          const scratch = await mkdtemp(join(tmpdir(), "fabdesk-build-erc-"));
          try {
            const erc = await ctx.services.kicad.runErc(cli, {
              schematic: rejectedAbs,
              outFile: join(scratch, "erc.json"),
              severity: "error",
              signal: ctx.signal,
            });
            rejectedErcDetails = erc.violations.slice(0, 15).map((v) => describeViolation(v));
          } catch {
            // Best-effort diagnostic enrichment only.
          } finally {
            await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
          }
        }
      }
    }

    const summary = {
      ok: result.ok,
      at: new Date().toISOString(),
      rebuild,
      durationMs: result.durationMs,
      errors: result.errors,
      warnings,
      counts: result.counts,
      ...(result.revision !== undefined ? { revision: result.revision } : {}),
      ...(result.removedCopper ? { removedCopper: result.removedCopper } : {}),
      ...(result.rejectedSchematicPath ? { rejectedSchematicPath: result.rejectedSchematicPath } : {}),
      ...(rejectedErcDetails.length ? { rejectedErcDetails } : {}),
      ...(layerCheck.layers ? { copperLayers: layerCheck.layers } : {}),
    };
    await writeReport(project, "build", summary);
    ctx.progress(1, "done");

    const lines = [
      result.ok
        ? `Build succeeded in ${result.durationMs} ms: ${result.counts.components} components, ${result.counts.nets} nets, ${result.counts.footprintsAdded} added, ${result.counts.footprintsPlaced} placed.`
        : `Build FAILED (${result.errors.length} error(s)):`,
      ...result.errors.slice(0, 20).map((e) => `- ${e.type ? `[${e.type}] ` : ""}${e.message}`),
      ...(rejectedErcDetails.length
        ? ["Rejected schematic ERC details:", ...rejectedErcDetails.map((d) => `  - ${d}`)]
        : []),
      ...(!result.ok && result.rejectedSchematicPath
        ? [`Rejected schematic preserved at ${result.rejectedSchematicPath}.`]
        : []),
      ...warnings.slice(0, 10).map((w) => `Warning: ${w.message}`),
    ];
    return { ...ok(lines.join("\n"), summary), isError: !result.ok };
  },
});

export const pcb_update_from_schematic = defineTool({
  name: "pcb_update_from_schematic",
  toolset: "core",
  title: "Update PCB from schematic",
  description:
    "Forward-annotate the saved schematic into board.kicad_pcb (equivalent to KiCad's Update PCB from Schematic). Pass dryRun=true to preview changes without saving.",
  inputSchema: {
    dryRun: z.boolean().default(false),
    preview: z.array(insertion).min(1).max(8).optional().describe("Dry-run only. Map missing schematic pins onto proposed footprint poses and inspect courtyard collisions even if ERC blocks sync."),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
    idempotentHint: false,
  },
  handler: async ({ dryRun, preview }, ctx) => {
    if (preview && !dryRun) throw new ToolError("Insertion preview requires dryRun=true", "invalid_args");
    const project = ctx.requireProject();
    const res = await ctx.services.design.syncSchematicToPcb(project.dir, dryRun);
    let geometry;
    let warning = "";
    if (preview) {
      try {
        const hierarchy = await inspectSavedHierarchy(ctx,project,undefined,{ownedFilesOnly:true});
        const xml = await savedXml(ctx,hierarchy);
        geometry = await previewInsertions(project.dir, await readFile(await jailPath(project.dir,PROJECT_FILES.boardPcb),"utf8"), xml, preview);
      } catch (e) { warning = "Preview unavailable: " + String(e); }
    }
    const text = [
      `${dryRun ? "Dry-run" : "Update"} PCB from schematic: ${res.ok ? "ok" : "BLOCKED"} (${res.update.newFootprints} new footprint(s), ${res.update.errors} update errors, ${res.update.warnings} warnings; ERC ${res.erc.errors} errors / ${res.erc.warnings} warnings${res.parity !== undefined ? `; parity ${res.parity}` : ""}; ${res.saved ? "saved" : "not saved"}).`,
      ...(warning ? [warning] : []),
      ...(geometry ? ["In-memory pose preview only. ERC and sync gates unchanged.",
        ...geometry.placements.map(r=>`${r.ref} ${r.side} ${r.rotation}°: ${r.pads.length} pad positions, ${r.unmapped.length} unmapped pins`),
        ...pinLines(geometry.checks).slice(0,32),
        ...geometry.overlaps.slice(0,16).map(o=>`Courtyard overlap ${o.refs.join(" / ")}: ${o.xMm} × ${o.yMm} mm`)] : []),
      ...(res.update.report?.trim() ? [res.update.report.trim().slice(0, 4000)] : []),
    ].join("\n");
    return { ...ok(text, geometry ? {...res,geometry} : res), isError: !res.ok || !!warning };
  },
});

export const v2AuthorTools = [
  schematic_edit,
  withMutationReceipt(circuit_build, { isReadOnlyCall: (args) => args["showSchema"] === true || args["validateOnly"] === true }),
  withMutationReceipt(pcb_update_from_schematic, { isReadOnlyCall: (args) => args["dryRun"] === true }),
] as const;
