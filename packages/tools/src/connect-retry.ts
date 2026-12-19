import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {suggestedSetting,type Options} from './connect-options';
/** Preserve the caller's geometry and movability while varying native KRT settings. */
export function krtRetry(input: Record<string,unknown>, reason: string, candidate: string | undefined, planId: string, effective: Record<string,unknown> = {}, blockers: string[] = []) {
 blockers=[...new Set([...blockers,...[...reason.matchAll(/(?:Blocking obstacles:|pre-existing blockers[^:]*:)\s*([^\n|;]+)/g)].flatMap(m=>m[1]!.split(',').map(n=>n.trim()).filter(Boolean))])];
 const options=(input['router_options'] ?? {}) as Options;
 const suggestion=suggestedSetting(reason,options);
 const {variants:_variants,keep:_keep,router_options:_options,...base}=input;
 const variants=[{router_options:{...options,'grid-step':Number(options['grid-step'] ?? effective['grid-step'] ?? .1)/2}},
  ...(suggestion ? [{router_options:{...options,...suggestion}}] : []),{router_options:{...options,escalation:'fab'}},
  {router_options:{...options,KICAD_RIP_PREEXISTING:'1'}},
  ...(!input['paired'] && blockers.length ? [{movable_nets:[...new Set([...(input['movable_nets'] as string[] ?? []),...blockers])],router_options:options}] : [])];
 return {mode:candidate === undefined ? 'full' : 'proof',...(candidate === undefined ? {} : {candidate}),plan:{id:planId},connect:{...base,router:'krt',variants}};
}
export const KRT_SETTINGS = 'Fabdesk sets (KRT default): escalation off (fab), no-fix-drc-settings true (false); KICAD_RIP_PREEXISTING 0, KICAD_RECONCILE_RIP_ESCALATION 0, KICAD_FINALIZE_RIP 0 (installed defaults unavailable); widths passed as KRT power-net widths.';
export async function krtEnvironmentDefaults(root: string): Promise<Record<string,string>> {
 const source=await readFile(join(root,'src/plugins/py_router/route.py'),'utf8');
 return Object.fromEntries([...source.matchAll(/(?:os\.)?environ\.get\(\s*['"](KICAD_(?:RIP_PREEXISTING|RECONCILE_RIP_ESCALATION|FINALIZE_RIP))['"]\s*,\s*['"]([^'"]+)['"]/g)].map(m=>[m[1]!,m[2]!]));
}
export async function krtSettings(root?: string | null) {
 const defaults=root ? await krtEnvironmentDefaults(root).catch(()=>({} as Record<string,string>)) : {};
 if(!Object.keys(defaults).length) return KRT_SETTINGS;
 return 'Fabdesk sets (KRT default): escalation off (fab), no-fix-drc-settings true (false), '+['KICAD_RIP_PREEXISTING','KICAD_RECONCILE_RIP_ESCALATION','KICAD_FINALIZE_RIP'].map(k=>`${k} 0${defaults[k] === undefined ? '' : ` (${defaults[k]})`}`).join(', ')+'; widths passed as KRT power-net widths.';
}
export function krtBlockers(stages: Array<Record<string,unknown>>): string[] {
 return [...new Set(stages.flatMap(s=>(s['JSON_SUMMARIES'] ?? [s['JSON_SUMMARY']]) as Array<any>).filter(Boolean).flatMap(s=>(s.blockers ?? []).flatMap((b:any)=>b.blocked_by ?? []).filter((b:any)=>b.preexisting).map((b:any)=>b.net as string)))];
}
