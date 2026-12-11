import { editLedgerFile } from "./ledger";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { writeJsonFile } from "../files";
import { parsePlan, type EditPlan } from "./plan";
import type { EditLedger } from "./measurements";
import { recordRepairWidths, recordMeasuredWidths } from "./repair-width";
import { EditStop } from "./sch";
const fields = ["allow_narrower", "allow_pair_change", "also_change"] as const;
export interface AllowanceAddition {
  at: string;
  field: typeof fields[number];
  reason: string;
  value: unknown;
}
const canonical = (x: unknown): string => JSON.stringify(x, (_key,value) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b))) : value);

/** Only cost allowances can extend a candidate's plan; the engineering change stays immutable. */
export async function updateCandidateAllowances(dir: string, input: unknown, pcbName?: string) {
  const plan = parsePlan(structuredClone(input));
  const file = await editLedgerFile(dir);
  if (!file) throw new EditStop("FAIL proof: no candidate receipt; run mode apply first.");
  const ledger = JSON.parse(await readFile(file,"utf8")) as EditLedger;
  for (const [key,value] of Object.entries(plan)) {
    if (fields.includes(key as typeof fields[number])) continue;
    if (canonical(value) !== canonical(ledger.plan[key as keyof EditPlan]))
      throw new EditStop(`FAIL proof: plan.${key} differs from the recorded candidate; re-apply the changed plan to create a new candidate.`);
  }
  const additions: AllowanceAddition[] = [];
  const next = structuredClone(ledger.plan);
  for (const field of fields) {
    const requested = plan[field];
    if (!requested) continue;
    const prior = next[field];
    const merged = field === "allow_pair_change"
      ? { pairs:[...new Map([...(next.allow_pair_change?.pairs ?? []), ...plan.allow_pair_change!.pairs].map(pair=>[[...pair].sort().join("\0"),pair])).values()], reason:requested.reason }
      : {nets:[...new Set([...(prior && "nets" in prior ? prior.nets : []), ...(requested as {nets:string[]}).nets])],reason:requested.reason};
    if (canonical(prior) === canonical(merged)) continue;
    Object.assign(next,{[field]:merged});
    additions.push({at:new Date().toISOString(),field,reason:requested.reason,value:merged});
  }
  if (additions.length) {
    // A newly authorized net gains the same immutable-source width history as at apply time.
    const extra = (next.also_change?.nets ?? []).filter(n => !ledger.scope?.repair_widths?.[n]);
    if (ledger.scope && extra.length) {
      const before = await readFile(join(dir,"before",pcbName ?? basename(ledger.impact.board)),"utf8");
      ledger.scope.measured_widths = {...ledger.scope.measured_widths,...recordMeasuredWidths(before,before,extra)};
      ledger.scope.repair_widths = {...ledger.scope.repair_widths,...recordRepairWidths(before,before,extra)};
    }
    ledger.plan = parsePlan(next);
    ledger.allowance_history = [...(ledger.allowance_history ?? []), ...additions];
    await writeJsonFile(file,ledger);
  }
  return ledger;
}
