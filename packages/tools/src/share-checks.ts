import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { z } from "zod/v4";
import { savedHierarchyRevision } from "@fabdesk/kicad";
import {
  AssemblyPcbCheckReceipt, PcbCheckSourceReceipt, ProjectDependencySnapshot,
  type ProjectBoardSources, type SharedBoard,
} from "@fabdesk/protocol";
import { inspectOwnedProjectFile } from "./assembly";
import { snapshotProjectDependencies, type ProjectDependencies } from "./project-dependencies";
import { publicationInProgress } from "./publication-visibility";

type Evidence = NonNullable<SharedBoard["checks"]["evidence"]>;
type Check = Evidence["drc"];
type Row = ProjectBoardSources["sources"][number];
type Hierarchy = Awaited<ReturnType<typeof savedHierarchyRevision>>;
const unverified = { state: "unverified" } as const;
const stale = { state: "stale" } as const;
const unavailable = { state: "unavailable" } as const;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const total = z.number().int().nonnegative();
const severity = z.enum(["error", "warning", "exclusion"]);
const included = z.array(severity).refine(values => values.includes("error") && values.includes("warning"));
const cli = z.object({ path: z.string().min(1), version: z.string().min(1) });
const entries = z.array(z.object({ severity }));
const counts = { errors: total, warnings: total };
const common = {
  violations: entries,
  projectDependencies: ProjectDependencySnapshot,
  unconnected_items: z.never().optional(),
  schematic_parity: z.never().optional(),
};
const drcReport = PcbCheckSourceReceipt.extend({
  ...common,
  measurement: z.never().optional(),
  boardSource: AssemblyPcbCheckReceipt.shape.boardSource.optional(),
  checkScope: z.object({ cli: z.string().min(1), refill: z.boolean(), severity: z.enum(["project", "all"]), parity: z.boolean(), dependencies: hash }).optional(),
  schematicParityChecked: z.boolean(),
  schematicHierarchy: z.object({
    scope: z.literal("complete saved hierarchy"), complete: z.literal(true),
    aggregateRevision: hash, referencedSheetCount: total.positive(),
    source: z.object({
      hierarchy: z.literal("native-kicad-project"), electrical: z.literal("packaged-kicad-cli-netlist"), kicadCli: cli,
    }),
  }).optional(),
  unconnected: entries, schematicParity: entries,
  counts: z.strictObject({ ...counts, unconnected: total }),
  raw: z.object({
    source: z.literal("board.kicad_pcb"), included_severities: included,
    violations: entries, unconnected_items: entries, schematic_parity: entries,
    sheets: z.never().optional(),
  }),
});
const ercReport = z.object({
  ...common,
  schematicHierarchy: z.never().optional(), schematicParityChecked: z.never().optional(),
  boardSource: z.never().optional(), pcbRevision: z.never().optional(),
  unconnected: z.never().optional(), schematicParity: z.never().optional(),
  counts: z.strictObject(counts),
  raw: z.object({
    source: z.literal("board.kicad_sch"), included_severities: included,
    sheets: z.array(z.object({ violations: entries })).nonempty(), violations: z.never().optional() }),
  measurement: z.object({
    source: z.literal("packaged-kicad-cli"), scope: z.literal("complete saved hierarchy"),
    evidenceLevel: z.literal("measured"), applicability: z.literal(true),
    reason: z.never().optional(), capturedAt: z.string().datetime(), kicadCli: cli,
    checkedRevision: hash, currentRevision: hash, revisionStable: z.boolean(),
    hierarchy: z.object({
      rootFile: z.literal("board.kicad_sch"), complete: z.literal(true),
      counts: z.object({ components: total.positive(), sheets: total.positive(), nets: total }),
      referencedSheetCount: total.positive(), referencedFiles: z.array(z.string()).nonempty(),
      sheets: z.array(z.object({ hierarchyPath: z.string(), nativePath: z.string(), identity: z.string() })).nonempty(),
    }),
  }),
});

// Count listed rows once, including exclusions. KiCad's severity totals include
// parity, but unconnected rows have their own count.
function listed(rows: z.infer<typeof entries>, saved: z.infer<typeof ercReport>["counts"], opens = 0): Check {
  if (rows.filter(r => r.severity === "error").length !== saved.errors ||
      rows.filter(r => r.severity === "warning").length !== saved.warnings) return unverified;
  return { state: "current", findingCount: rows.length + opens };
}

function dependencyIssue(saved: ProjectDependencySnapshot, current: ProjectDependencies | null) {
  if (!current) return unavailable;
  // Missing optional project settings are recorded as null even for valid projects.
  const optional = ["board.kicad_pro", "board.kicad_dru", "fp-lib-table", "sym-lib-table"];
  if (saved.unresolved.length || current.unresolved.length ||
      !saved.external || saved.external.some(f => !f.sha256) ||
      saved.files.some(f => !f.sha256 && !optional.includes(f.path)) ||
      !optional.every(path => saved.files.some(f => f.path === path))) return unverified;
  if (saved.revision !== current.revision) return stale;
  return isDeepStrictEqual(saved, current) ? null : unverified;
}

function qualifyDrc(report: z.infer<typeof drcReport>, row: Row, scope: ProjectBoardSources,
  deps: ProjectDependencies | null, hierarchy: Hierarchy): Check {
  const { boardSource, checkScope, schematicHierarchy: parity, schematicParityChecked, raw } = report;
  if (scope.mode === "assembly") {
    if (boardSource?.projectId !== scope.projectId || boardSource.sourceId !== row.source.id ||
        boardSource.manifestSha256 !== scope.manifestSha256 || schematicParityChecked) return unverified;
  } else if (boardSource || !checkScope) return unverified;
  if (checkScope && (checkScope.dependencies !== report.projectDependencies.revision ||
      checkScope.parity !== schematicParityChecked)) return unverified;
  if (report.pcbRevision.sha256 !== row.pcbSha256) return stale;
  if (report.pcbRevision.bytes !== row.bytes || !!parity !== schematicParityChecked ||
      (!parity && report.schematicParity.length)) return unverified;
  const issue = dependencyIssue(report.projectDependencies, deps);
  if (issue) return issue;
  if (parity) {
    if (!hierarchy || parity.source.kicadCli.version !== checkScope?.cli) return unverified;
    if (parity.aggregateRevision !== hierarchy.revision) return stale;
    if (parity.referencedSheetCount !== hierarchy.sheets.length) return unverified;
  }
  if (!isDeepStrictEqual(report.violations, raw.violations) ||
      !isDeepStrictEqual(report.unconnected, raw.unconnected_items) ||
      !isDeepStrictEqual(report.schematicParity, raw.schematic_parity) ||
      report.counts.unconnected !== report.unconnected.length) return unverified;
  return listed([...report.violations, ...report.schematicParity], report.counts, report.unconnected.length);
}

function qualifyErc(report: z.infer<typeof ercReport>, deps: ProjectDependencies | null, current: Hierarchy): Check {
  const { checkedRevision, currentRevision, revisionStable, hierarchy } = report.measurement;
  if (!revisionStable || checkedRevision !== currentRevision) return stale;
  const issue = dependencyIssue(report.projectDependencies, deps);
  if (issue) return issue;
  if (!current) return unverified;
  if (checkedRevision !== current.revision) return stale;
  if (hierarchy.counts.sheets !== current.sheets.length ||
      hierarchy.referencedSheetCount !== current.sheets.length ||
      report.raw.sheets.length !== current.sheets.length ||
      !isDeepStrictEqual(hierarchy.sheets, current.sheets) ||
      !isDeepStrictEqual(hierarchy.referencedFiles, current.referencedFiles) ||
      !isDeepStrictEqual(report.violations, report.raw.sheets.flatMap(s => s.violations))) return unverified;
  return listed(report.violations, report.counts);
}

/** Nothing supplied by a report chooses a file to read or flows into public text. */
export async function captureShareChecks(
  root: string, scope: ProjectBoardSources, row: Row, board: SharedBoard,
  read: (path: string, limit: number) => Promise<string | null>,
  recheck: Array<() => Promise<boolean>>,
) {
  const evidence: Evidence = { version: 1, drc: unavailable, erc: unavailable };
  board.checks = { ...unverified, findingCount: null, evidence };
  if (row.source.location !== "project" || (board.sourceState !== "pcb" && board.sourceState !== "schematic-only")) return;
  const dir = join(root, row.source.directory);
  const load = async (kind: "drc" | "erc") => {
    const text = await read(`reports/${kind}.json`, 10 * 1024 * 1024);
    if (text === null) { evidence[kind] = { state: "missing" }; return; }
    evidence[kind] = unverified;
    try { return JSON.parse(text) as unknown; } catch { return; }
  };
  const drc = drcReport.safeParse(board.sourceAvailable ? await load("drc") : undefined);
  // verify_erc does not bind a member receipt to an assembly declaration.
  const erc = ercReport.safeParse(scope.mode === "single" ? await load("erc") : undefined);
  if (!drc.success && !erc.success) return;

  const dependencies = async () => {
    if (await publicationInProgress(dir)) throw new Error("Publication in progress");
    // The dependency reader opens these inputs directly. Reject aliases first.
    for (const path of ["fabdesk.json", "board.kicad_sch", "board.kicad_pro", "board.kicad_dru", "fp-lib-table", "sym-lib-table"]) {
      try { await inspectOwnedProjectFile(dir, path, 128 * 1024 * 1024); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return snapshotProjectDependencies(dir);
  };
  const deps = await dependencies().catch(() => null);
  const hierarchy = deps && (erc.success || drc.data?.schematicParityChecked)
    ? await savedHierarchyRevision(dir).catch(() => null) : null;
  if (drc.success) evidence.drc = qualifyDrc(drc.data, row, scope, deps, hierarchy);
  if (erc.success) evidence.erc = qualifyErc(erc.data, deps, hierarchy);
  if (deps) recheck.push(async () => (await dependencies()).revision === deps.revision &&
    (!hierarchy || (await savedHierarchyRevision(dir))?.revision === hierarchy.revision));
}
