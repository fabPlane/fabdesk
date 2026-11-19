import { editLedgerFile } from "./ledger";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { writeJsonFile } from "../files";
import { parsePlan, type EditPlan } from "./plan";
import type { EditLedger } from "./contract";
import { recordRepairWidths } from "./repair-width";
import { EditStop } from "./sch";
export const LOOSENING_DECLARATIONS = {
  allow_narrower: {proofExtension:true}, allow_pair_change:{proofExtension:true}, also_change:{proofExtension:true},
  "stack.board_setup":{proofExtension:false},
} as const;
const fields = Object.keys(LOOSENING_DECLARATIONS).filter(k=>LOOSENING_DECLARATIONS[k as keyof typeof LOOSENING_DECLARATIONS].proofExtension) as Array<"allow_narrower"|"allow_pair_change"|"also_change">;
export function enforceEditPolicy(plan:EditPlan,policy?:{forbid_choices?:string[]}) {
  for (const field of Object.keys(LOOSENING_DECLARATIONS)) {
    const value=field.split(".").reduce<unknown>((v,k)=>v && typeof v==="object" ? (v as Record<string,unknown>)[k] : undefined,plan);
    if (value && policy?.forbid_choices?.includes(field)) throw new EditStop(`FAIL owner edit_policy.forbid_choices forbids ${field}; remove this declaration and revise the edit, or obtain an owner policy change before re-applying.`);
  }
}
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
export async function updateCandidateAllowances(dir: string, input: unknown, policy?: {forbid_choices?: string[]}, pcbName?: string) {
  const plan = parsePlan(structuredClone(input));
  enforceEditPolicy(plan,policy);
  const file = await editLedgerFile(dir);
  if (!file) throw new EditStop("FAIL proof: no candidate receipt; run mode apply first.");
  const ledger = JSON.parse(await readFile(file,"utf8")) as EditLedger;
  enforceEditPolicy(ledger.plan,policy);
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
    if (policy?.forbid_choices?.includes(field))
      throw new EditStop(`FAIL proof: owner edit_policy.forbid_choices forbids ${field}; keep the original routing or revise the edit and re-apply.`);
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
      ledger.scope.repair_widths = {...ledger.scope.repair_widths,...recordRepairWidths(before,before,extra)};
    }
    ledger.plan = parsePlan(next);
    ledger.allowance_history = [...(ledger.allowance_history ?? []), ...additions];
    await writeJsonFile(file,ledger);
  }
  return ledger;
}
