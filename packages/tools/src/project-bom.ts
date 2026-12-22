import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { kicadVersionAtLeast } from "@fabdesk/kicad";
import { ASSEMBLY_MANIFEST_PATH, NetlistFile, ProjectPartsFile, projectBomLines, type NetlistComponent, type ProjectBomSnapshot, type BomSourceCoverage } from "@fabdesk/protocol";
import { inspectOwnedProjectFile, inspectProjectBoardSources } from "./assembly";
import { pcbInventoryFootprints } from "./board-file-rows";
import { jailPath } from "./fs";
import { ToolError, type ToolContext } from "./registry";
import { inspectSavedSchematicOffline } from "./saved-schematic";
import { requireKicad } from "./tools/common";
import { componentFile,enrichBom } from "./component-identity";
import { nativeBomComponents, parseNativeBomCsv } from "./bom-csv";

export interface ExtractedBomExcludedItem {
  ref: string;
  value: string;
  footprint: string;
  reasons: string[];
  sourceId: string | null;
}

export interface ProjectBomExtractResult extends ProjectBomSnapshot {
  bomKind: "assembly-bom" | "partial-bom" | "board-inventory";
  purchasingReady: boolean;
  cartSyncAllowed: boolean;
  variant: string | null;
  reader: "kicad-cli" | "file" | "mixed";
  excluded: {
    count: number;
    items?: ExtractedBomExcludedItem[];
  };
  issues: string[];
  unavailable?: Record<string, string>;
}

function validateDeclaredVariant(proText: string | null, variant: string): void {
  if (!proText) {
    throw new ToolError(
      `Cannot validate variant "${variant}": board.kicad_pro is absent.`,
      "invalid_args",
      { variant },
    );
  }
  let config: { schematic?: { variants?: unknown } };
  try {
    config = JSON.parse(proText) as { schematic?: { variants?: unknown } };
  } catch {
    throw new ToolError(
      `Cannot validate variant "${variant}": board.kicad_pro is not valid JSON.`,
      "invalid_args",
      { variant },
    );
  }
  const variants = config.schematic?.variants;
  const found =
    Array.isArray(variants) &&
    variants.some(
      (entry) =>
        entry === variant ||
        (entry && typeof entry === "object" && (entry as { name?: unknown }).name === variant),
    );
  if (!found) {
    throw new ToolError(
      `Variant "${variant}" is not declared in board.kicad_pro.`,
      "invalid_args",
      { variant },
    );
  }
}

/**
 * Read-only, offline-capable BOM extraction backed by the project BOM model.
 * - Uses native kicad-cli schematic BOM when available.
 * - Falls back to offline saved-file schematic parsing when kicad-cli is absent.
 * - Falls back to saved circuit.netlist.json when no schematic exists.
 * - For a PCB alone, returns a clearly scoped `board-inventory` (never a purchasing BOM).
 * - Preserves assembly manifest multipliers, repeat sheet instances, DNP exclusions, and off-board parts.
 * - Never writes files or modifies the project.
 */
export async function extractProjectBom(
  ctx: ToolContext,
  opts: { includeDnp?: boolean; variant?: string; pcb?: string } = {},
): Promise<ProjectBomExtractResult> {
  if (ctx.board) {
    throw new ToolError(
      "Project BOM counts declared physical instances; open it at project scope.",
      "precondition",
    );
  }
  const project = ctx.requireProject();
  const root = await realpath(project.dir);
  const membership = await inspectProjectBoardSources(project);
  const cli = await ctx.services.kicad.resolveCli(ctx.signal).catch(() => null);

  if (opts.variant && !cli) {
    throw new ToolError(
      `Named variant "${opts.variant}" requires kicad-cli; omit variant to inspect the default saved-file BOM offline.`,
      "unavailable",
      { capability: "kicadCli", variant: opts.variant },
    );
  }

  const inputs = new Map<string, string>();
  const absent = new Set<string>();
  const read = async (path: string, content = true) => {
    try {
      const file = await inspectOwnedProjectFile(
        root,
        path,
        content ? 10 * 1024 * 1024 : 512 * 1024 * 1024,
        content,
      );
      if (inputs.has(path) && inputs.get(path) !== file.sha256) {
        throw new ToolError("BOM inputs changed while reading; refresh the parts list.", "precondition");
      }
      inputs.set(path, file.sha256);
      return file;
    } catch (error) {
      if (missing(error)) {
        absent.add(path);
        return null;
      }
      throw error;
    }
  };

  if (membership.manifestSha256) inputs.set(ASSEMBLY_MANIFEST_PATH, membership.manifestSha256);
  else absent.add(ASSEMBLY_MANIFEST_PATH);

  const components: NetlistComponent[] = [];
  const excludedItems: ExtractedBomExcludedItem[] = [];
  const coverage: BomSourceCoverage[] = [];
  const issues: string[] = [];
  const unavailable: Record<string, string> = {};
  let usedCli = false;
  let usedFile = false;

  const explicitPcbRel = opts.pcb
    ? relative(root, await jailPath(root, opts.pcb)).split(sep).join("/")
    : null;

  for (const record of membership.sources) {
    if (ctx.signal.aborted) throw new ToolError("cancelled", "cancelled");
    const source = record.source;
    const assembly = membership.mode === "assembly";
    const instanceIds =
      membership.assembly?.instances
        .filter((instance) => instance.sourceId === source.id)
        .map((instance) => instance.id) ?? [];
    const multiplier = assembly ? instanceIds.length : 1;
    const directory = source.location === "project" ? source.directory : "";
    const entry: BomSourceCoverage = {
      sourceId: assembly ? source.id : null,
      name: source.name,
      directory,
      instanceIds,
      multiplier,
      status: "unavailable",
      componentCount: 0,
    };
    coverage.push(entry);
    if (!multiplier) {
      entry.status = "unused";
      entry.reason = "No physical instance is declared; this source contributes no quantity.";
      continue;
    }
    if (
      source.location !== "project" ||
      (assembly && record.status !== "available" && record.status !== "missing")
    ) {
      entry.reason = record.reason ?? "Board source is unavailable.";
      continue;
    }

    const prefix = directory === "." ? "" : `${directory}/`;
    if (record.pcbPath && record.pcbSha256) inputs.set(record.pcbPath, record.pcbSha256);

    try {
      if (assembly && record.status === "missing") await read(`${prefix}board.kicad_pcb`, false);
      const useExplicitPcbOnly = Boolean(!assembly && explicitPcbRel && explicitPcbRel !== "board.kicad_pcb");
      const schematic = useExplicitPcbOnly ? null : await read(`${prefix}board.kicad_sch`, false);
      let sourceComponents: NetlistComponent[] | null = null;

      if (schematic) {
        const pro = await read(`${prefix}board.kicad_pro`, Boolean(opts.variant));
        if (opts.variant) {
          validateDeclaredVariant(pro?.text ?? null, opts.variant);
        }
        const projectDir = join(root, directory);

        if (cli) {
          const hierarchy = await ctx.services.kicad.inspectSchematicHierarchy(cli, {
            projectDir,
            rootSchematic: join(projectDir, "board.kicad_sch"),
            ...(pro ? { projectFile: join(projectDir, "board.kicad_pro") } : {}),
            ownedFilesOnly: true,
            signal: ctx.signal,
          });
          if (!hierarchy.complete) {
            throw new Error(
              "The saved schematic hierarchy is incomplete. Resolve its missing or unreadable sheets.",
            );
          }
          const bom = await ctx.services.kicad.exportOwnedSchematicBom(cli, {
            projectDir,
            hierarchy,
            includeDnp: true,
            ...(opts.variant ? { variant: opts.variant } : {}),
            signal: ctx.signal,
          });
          for (const file of bom.sourceFiles) {
            const path = `${prefix}${file.path}`;
            if (inputs.has(path) && inputs.get(path) !== file.sha256) {
              throw new ToolError("BOM inputs changed while reading; refresh the parts list.", "precondition");
            }
            inputs.set(path, file.sha256);
          }
          entry.status = "native-schematic";
          entry.sourceRevision = bom.sourceRevision;
          entry.sourceFiles = bom.sourceFiles.map((file) => ({
            path: `${prefix}${file.path}`,
            sha256: file.sha256,
          }));
          const parsedBom = parseNativeBomCsv(bom.csv);
          sourceComponents = parsedBom.included;
          const pushExcluded = (ex: { ref: string; value: string; footprint: string; reasons: string[] }) => {
            if (assembly) {
              for (const instance of instanceIds) {
                excludedItems.push({
                  ref: `${instance}:${ex.ref}`,
                  value: ex.value,
                  footprint: ex.footprint,
                  reasons: ex.reasons,
                  sourceId: source.id,
                });
              }
            } else {
              excludedItems.push({
                ref: ex.ref,
                value: ex.value,
                footprint: ex.footprint,
                reasons: ex.reasons,
                sourceId: null,
              });
            }
          };
          for (const ex of parsedBom.excluded) pushExcluded(ex);

          // KiCad 10+ deprecates/ignores --include-excluded-from-bom and omits `in_bom no` symbols from
          // `sch export bom` CSV. Recover base-schematic `exclude_from_bom` items from the captured
          // saved `.kicad_sch` files for the default variant; for named variants, disclose the limit.
          if (kicadVersionAtLeast(cli.version, "10.0")) {
            if (opts.variant) {
              unavailable["excluded_from_bom_list"] =
                "KiCad 10+ sch export bom omits exclude_from_bom rows (--include-excluded-from-bom is deprecated); variant-specific exclude_from_bom items are excluded from fitted quantities but cannot be enumerated from the native CSV.";
            } else {
              try {
                const offline = await inspectSavedSchematicOffline({
                  projectDir,
                  rootSchematic: join(projectDir, "board.kicad_sch"),
                  ...(pro ? { projectFile: join(projectDir, "board.kicad_pro") } : {}),
                  ownedFilesOnly: true,
                });
                const accounted = new Set([
                  ...parsedBom.included.map((c) => c.ref),
                  ...parsedBom.excluded.map((c) => c.ref),
                ]);
                for (const comp of offline.components) {
                  if (!comp.excludeFromBom || accounted.has(comp.ref)) continue;
                  const reasons: string[] = [];
                  if (comp.dnp) reasons.push("dnp");
                  reasons.push("exclude_from_bom");
                  if (comp.excludeFromBoard) reasons.push("exclude_from_board");
                  pushExcluded({
                    ref: comp.ref,
                    value: comp.value,
                    footprint: comp.footprint,
                    reasons,
                  });
                }
              } catch {
                unavailable["excluded_from_bom_list"] =
                  "KiCad 10+ sch export bom omits exclude_from_bom rows and saved schematic recovery was unavailable for this source.";
              }
            }
          }
          usedCli = true;
        } else {
          // Offline saved-file schematic parsing (no kicad-cli required)
          const offline = await inspectSavedSchematicOffline({
            projectDir,
            rootSchematic: join(projectDir, "board.kicad_sch"),
            ...(pro ? { projectFile: join(projectDir, "board.kicad_pro") } : {}),
            ownedFilesOnly: true,
          });
          if (offline.sheets.length === 0 && offline.issues.length > 0) {
            const first = offline.issues[0]!;
            throw new Error(`Invalid or unreadable root schematic "${first.path}": ${first.detail}`);
          }
          for (const file of offline.sourceFiles) {
            const path = `${prefix}${file.path}`;
            if (inputs.has(path) && inputs.get(path) !== file.sha256) {
              throw new ToolError("BOM inputs changed while reading; refresh the parts list.", "precondition");
            }
            inputs.set(path, file.sha256);
          }
          if (offline.unresolved.hierarchy.length) {
            for (const h of offline.unresolved.hierarchy) issues.push(`${source.name}: ${h}`);
          }
          if (offline.unresolved.duplicateReferences.length) {
            issues.push(
              `${source.name}: duplicate references (${offline.unresolved.duplicateReferences.join(", ")})`,
            );
          }
          if (offline.unresolved.unannotatedReferences.length) {
            issues.push(
              `${source.name}: unannotated references (${offline.unresolved.unannotatedReferences.join(", ")})`,
            );
          }
          entry.status = "saved-schematic";
          entry.sourceRevision = offline.aggregateRevision;
          entry.sourceFiles = offline.sourceFiles.map((file) => ({
            path: `${prefix}${file.path}`,
            sha256: file.sha256,
          }));
          entry.reason = offline.hierarchyResolved
            ? "Parsed from saved .kicad_sch files without kicad-cli; native KiCad variant and ERC checks were not run."
            : `Saved schematic hierarchy is incomplete (${offline.unresolved.hierarchy.join("; ")}); part counts are partial.`;
          unavailable["native_bom_export"] =
            "kicad-cli is not available; BOM was extracted from saved .kicad_sch files without native variant or ERC verification.";

          sourceComponents = [];
          for (const comp of offline.components) {
            const reasons: string[] = [];
            if (comp.dnp) reasons.push("dnp");
            if (comp.excludeFromBom) reasons.push("exclude_from_bom");
            if (comp.excludeFromBoard) reasons.push("exclude_from_board");
            if (reasons.length) {
              if (assembly) {
                for (const instance of instanceIds) {
                  excludedItems.push({
                    ref: `${instance}:${comp.ref}`,
                    value: comp.value,
                    footprint: comp.footprint,
                    reasons,
                    sourceId: source.id,
                  });
                }
              } else {
                excludedItems.push({
                  ref: comp.ref,
                  value: comp.value,
                  footprint: comp.footprint,
                  reasons,
                  sourceId: null,
                });
              }
              continue;
            }
            sourceComponents.push({
              ref: comp.ref,
              value: comp.value,
              footprint: comp.footprint,
              ...(Object.keys(comp.fields).length ? { fields: comp.fields } : {}),
            });
          }
          usedFile = true;
        }
      } else {
        if (opts.variant) {
          throw new ToolError(
            `Named variant "${opts.variant}" requires a native KiCad schematic (board.kicad_sch); board source "${source.name}" has no schematic.`,
            "precondition",
            { variant: opts.variant, sourceId: source.id },
          );
        }
        const netlist = useExplicitPcbOnly ? null : await read(`${prefix}circuit.netlist.json`);
        if (netlist) {
          sourceComponents = NetlistFile.parse(JSON.parse(netlist.text!)).netlist.components;
          entry.status = "saved-netlist";
          entry.sourceRevision = netlist.sha256;
          entry.sourceFiles = [{ path: `${prefix}circuit.netlist.json`, sha256: netlist.sha256 }];
          entry.reason =
            "Saved design netlist only; native schematic exclusions and PCB parity have not been checked.";
          usedFile = true;
        } else {
          // PCB-only fallback: clearly scoped as a physical board inventory, NEVER a purchasing BOM.
          const pcbRel = useExplicitPcbOnly ? explicitPcbRel! : `${prefix}board.kicad_pcb`;
          const pcbFile = await read(pcbRel, true);
          if (!pcbFile?.text) {
            entry.status = "missing-schematic";
            entry.reason =
              "Add a native schematic, saved design netlist, or saved PCB to list this board's parts.";
            continue;
          }
          const footprints = pcbInventoryFootprints(pcbFile.text, pcbRel);
          const seenRefs = new Set<string>();
          const dupRefs = new Set<string>();
          sourceComponents = [];
          for (const fp of footprints) {
            if (seenRefs.has(fp.ref)) {
              dupRefs.add(fp.ref);
            }
            seenRefs.add(fp.ref);
            const reasons: string[] = [];
            if (fp.dnp) reasons.push("dnp");
            if (fp.excludeFromBom) reasons.push("exclude_from_bom");
            if (reasons.length) {
              if (assembly) {
                for (const instance of instanceIds) {
                  excludedItems.push({
                    ref: `${instance}:${fp.ref}`,
                    value: fp.value,
                    footprint: fp.footprint,
                    reasons,
                    sourceId: source.id,
                  });
                }
              } else {
                excludedItems.push({
                  ref: fp.ref,
                  value: fp.value,
                  footprint: fp.footprint,
                  reasons,
                  sourceId: null,
                });
              }
              continue;
            }
            sourceComponents.push({
              ref: fp.ref,
              value: fp.value,
              footprint: fp.footprint,
              ...(Object.keys(fp.fields).length ? { fields: fp.fields } : {}),
            });
          }
          if (dupRefs.size > 0) {
            issues.push(`${source.name}: duplicate PCB footprint references (${[...dupRefs].sort().join(", ")})`);
          }
          entry.status = "pcb-inventory";
          entry.sourceRevision = pcbFile.sha256;
          entry.sourceFiles = [{ path: pcbRel, sha256: pcbFile.sha256 }];
          entry.reason =
            "Board footprint inventory from saved PCB only (no schematic or netlist). Physical footprints may omit schematic-only parts, DNP intent, or MPNs; do not promote to a purchasing BOM.";
          unavailable["purchasing_bom"] =
            "No schematic or netlist is present; PCB-only extraction is a physical board inventory and cannot be promoted to a purchasing BOM or synchronized to a cart.";
          usedFile = true;
        }
      }

      const assignments = await read(prefix + componentFile);
      if (assignments?.text && sourceComponents) {
        const pcb = await read(prefix + "board.kicad_pcb");
        if (pcb?.text) enrichBom(sourceComponents, pcb.text, assignments.text);
      }

      const includedRefs = new Set(projectBomLines(sourceComponents, []).flatMap((line) => line.refs));
      entry.componentCount = includedRefs.size;
      const included = (sourceComponents ?? []).filter((component) => includedRefs.has(component.ref));
      if (assembly) {
        for (const instance of instanceIds) {
          components.push(...included.map((component) => ({ ...component, ref: `${instance}:${component.ref}` })));
        }
      } else {
        components.push(...included);
      }
    } catch (error) {
      if (ctx.signal.aborted) throw new ToolError("cancelled", "cancelled");
      if (error instanceof ToolError && (error.code === "invalid_args" || error.code === "unavailable" || (opts.variant && error.code === "precondition"))) {
        throw error;
      }
      entry.status = "failed";
      entry.reason = error instanceof Error ? error.message : String(error);
      issues.push(`${source.name}: ${entry.reason}`);
    }
  }

  const extraFile = await read("project.parts.json");
  const extras = extraFile ? ProjectPartsFile.parse(JSON.parse(extraFile.text!)).parts : [];
  const lines = projectBomLines(components, extras);

  const activeCoverage = coverage.filter((s) => s.status !== "unused");
  const complete =
    coverage.every((source) => source.status === "native-schematic" || source.status === "unused") &&
    issues.length === 0;
  const isBoardInventoryOnly =
    activeCoverage.length > 0 && activeCoverage.every((source) => source.status === "pcb-inventory");
  const bomKind: ProjectBomExtractResult["bomKind"] = complete
    ? "assembly-bom"
    : isBoardInventoryOnly
      ? "board-inventory"
      : "partial-bom";
  const purchasingReady = complete && bomKind === "assembly-bom";
  const cartSyncAllowed = complete && bomKind === "assembly-bom";
  const reader: ProjectBomExtractResult["reader"] =
    usedCli && usedFile ? "mixed" : usedCli ? "kicad-cli" : "file";

  const receipt = {
    projectId: project.id,
    manifestSha256: membership.manifestSha256,
    ...(opts.variant ? { variant: opts.variant } : {}),
    lines,
    coverage,
    inputs: [...inputs].map(([path, sha256]) => ({ path, sha256 })).sort((a, b) => a.path.localeCompare(b.path)),
    absentInputs: [...absent].sort(),
  };
  await assertProjectBomInputs(root, receipt);

  const notes = [
    "Quantities use declared physical instances. Off-board hardware is counted once per project.",
    ...(isBoardInventoryOnly
      ? [
          "BOARD INVENTORY ONLY: Derived from saved PCB footprints without a schematic or netlist. Never promote directly to a purchasing BOM or cart sync.",
        ]
      : [
          "Native BOM exclusions are respected. Source coverage is separate from PCB parity, electrical checks and purchasing readiness.",
        ]),
    ...(excludedItems.length
      ? [`${excludedItems.length} DNP/excluded item(s) omitted from fitted quantities.`]
      : []),
  ];

  return {
    contract: "fabplane.project-bom.v1",
    ...receipt,
    revision: hash(JSON.stringify(receipt)),
    capturedAt: new Date().toISOString(),
    complete,
    notes,
    bomKind,
    purchasingReady,
    cartSyncAllowed,
    variant: opts.variant ?? null,
    reader,
    excluded: {
      count: excludedItems.length,
      ...(opts.includeDnp ? { items: excludedItems } : {}),
    },
    issues,
    ...(Object.keys(unavailable).length ? { unavailable } : {}),
  };
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

/** One source receipt for displayed quantities and CSV. No PCB artwork or implicit root membership. */
export async function readProjectBom(ctx: ToolContext): Promise<ProjectBomSnapshot> {
  if (ctx.board) throw new ToolError("Project BOM counts declared physical instances; open it at project scope.", "precondition");
  const project = ctx.requireProject(), root = await realpath(project.dir);
  const membership = await inspectProjectBoardSources(project);
  const inputs = new Map<string, string>(), absent = new Set<string>();
  const read = async (path: string, content = true) => {
    try {
      const file = await inspectOwnedProjectFile(root, path, content ? 10 * 1024 * 1024 : 512 * 1024 * 1024, content);
      if (inputs.has(path) && inputs.get(path) !== file.sha256) throw new ToolError("BOM inputs changed while reading; refresh the parts list.", "precondition");
      inputs.set(path, file.sha256); return file;
    } catch (error) { if (missing(error)) { absent.add(path); return null; } throw error; }
  };
  if (membership.manifestSha256) inputs.set(ASSEMBLY_MANIFEST_PATH, membership.manifestSha256);
  else absent.add(ASSEMBLY_MANIFEST_PATH);
  const components: NetlistComponent[] = [], coverage: BomSourceCoverage[] = [];
  for (const record of membership.sources) {
    if (ctx.signal.aborted) throw new ToolError("cancelled", "cancelled");
    const source = record.source, assembly = membership.mode === "assembly";
    const instanceIds = membership.assembly?.instances.filter(instance => instance.sourceId === source.id).map(instance => instance.id) ?? [];
    const multiplier = assembly ? instanceIds.length : 1;
    const directory = source.location === "project" ? source.directory : "";
    const entry: BomSourceCoverage = { sourceId: assembly ? source.id : null, name: source.name, directory, instanceIds, multiplier, status: "unavailable", componentCount: 0 };
    coverage.push(entry);
    if (!multiplier) { entry.status = "unused"; entry.reason = "No physical instance is declared; this source contributes no quantity."; continue; }
    if (source.location !== "project" || (assembly && record.status !== "available" && record.status !== "missing")) { entry.reason = record.reason ?? "Board source is unavailable."; continue; }
    const prefix = directory === "." ? "" : `${directory}/`;
    if (record.pcbPath && record.pcbSha256) inputs.set(record.pcbPath, record.pcbSha256);
    try {
      if (assembly && record.status === "missing") await read(`${prefix}board.kicad_pcb`, false);
      const schematic = await read(`${prefix}board.kicad_sch`, false);
      let sourceComponents: NetlistComponent[];
      if (schematic) {
        const pro = await read(`${prefix}board.kicad_pro`, false);
        const cli = await requireKicad(ctx), projectDir = join(root, directory);
        const hierarchy = await ctx.services.kicad.inspectSchematicHierarchy(cli, { projectDir, rootSchematic: join(projectDir, "board.kicad_sch"), ...(pro ? { projectFile: join(projectDir, "board.kicad_pro") } : {}), ownedFilesOnly: true, signal: ctx.signal });
        if (!hierarchy.complete) throw new Error("The saved schematic hierarchy is incomplete. Resolve its missing or unreadable sheets.");
        const bom = await ctx.services.kicad.exportOwnedSchematicBom(cli, { projectDir, hierarchy, signal: ctx.signal });
        for (const file of bom.sourceFiles) {
          const path = `${prefix}${file.path}`;
          if (inputs.has(path) && inputs.get(path) !== file.sha256) throw new ToolError("BOM inputs changed while reading; refresh the parts list.", "precondition");
          inputs.set(path, file.sha256);
        }
        entry.status = "native-schematic"; entry.sourceRevision = bom.sourceRevision;
        entry.sourceFiles = bom.sourceFiles.map(file => ({ path: `${prefix}${file.path}`, sha256: file.sha256 }));
        sourceComponents = nativeBomComponents(bom.csv);
      } else {
        const netlist = await read(`${prefix}circuit.netlist.json`);
        if (!netlist) { entry.status = "missing-schematic"; entry.reason = "Add a native schematic or saved design netlist to list this board’s parts."; continue; }
        sourceComponents = NetlistFile.parse(JSON.parse(netlist.text!)).netlist.components;
        entry.status = "saved-netlist"; entry.sourceRevision = netlist.sha256;
        entry.sourceFiles = [{ path: `${prefix}circuit.netlist.json`, sha256: netlist.sha256 }];
        entry.reason = "Saved design netlist only; native schematic exclusions and PCB parity have not been checked.";
      }
      const assignments=await read(prefix+componentFile);
      if(assignments?.text){
        const pcb=await read(prefix+"board.kicad_pcb");
        if(pcb?.text)enrichBom(sourceComponents,pcb.text,assignments.text);
      }
      const includedRefs = new Set(projectBomLines(sourceComponents, []).flatMap(line => line.refs));
      entry.componentCount = includedRefs.size;
      const included = sourceComponents.filter(component => includedRefs.has(component.ref));
      if (assembly) for (const instance of instanceIds) components.push(...included.map(component => ({ ...component, ref: `${instance}:${component.ref}` })));
      else components.push(...included);
    } catch (error) {
      if (ctx.signal.aborted) throw new ToolError("cancelled", "cancelled");
      entry.status = "failed"; entry.reason = error instanceof Error ? error.message : String(error);
    }
  }
  const extraFile = await read("project.parts.json");
  const extras = extraFile ? ProjectPartsFile.parse(JSON.parse(extraFile.text!)).parts : [];
  const lines = projectBomLines(components, extras);
  const complete = coverage.every(source => source.status === "native-schematic" || source.status === "unused");
  const receipt = { projectId: project.id, manifestSha256: membership.manifestSha256, lines, coverage, inputs: [...inputs].map(([path, sha256]) => ({ path, sha256 })).sort((a, b) => a.path.localeCompare(b.path)), absentInputs: [...absent].sort() };
  await assertProjectBomInputs(root, receipt);
  return { contract: "fabplane.project-bom.v1", ...receipt, revision: hash(JSON.stringify(receipt)), capturedAt: new Date().toISOString(), complete, notes: ["Quantities use declared physical instances. Off-board hardware is counted once per project.", "Native BOM exclusions are respected. Source coverage is separate from PCB parity, electrical checks and purchasing readiness."] };
}

export async function assertProjectBomInputs(root: string, snapshot: Pick<ProjectBomSnapshot, "inputs" | "absentInputs">): Promise<void> {
  root = await realpath(root);
  for (const input of snapshot.inputs) {
    const current = await inspectOwnedProjectFile(root, input.path, 512 * 1024 * 1024).catch(() => null);
    if (current?.sha256 !== input.sha256) throw new ToolError("BOM inputs changed; refresh and review the parts list before exporting.", "precondition");
  }
  for (const path of snapshot.absentInputs) {
    try { await inspectOwnedProjectFile(root, path, 512 * 1024 * 1024); }
    catch (error) { if (missing(error)) continue; throw new ToolError("BOM inputs changed; refresh and review the parts list before exporting.", "precondition"); }
    throw new ToolError("BOM inputs changed; refresh and review the parts list before exporting.", "precondition");
  }
}
