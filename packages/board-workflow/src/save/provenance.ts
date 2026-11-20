export interface OwnerRule { kind?: "recorded-decision"; id: string; source: string; provenance: "owner-confirmed" | "inferred" | "product-default" | "unresolved"; value: unknown }
export interface RuleMeasurement { before: unknown; after: unknown; pass: boolean | null; reason?: string }
/** Field presence and onboarding's confirmed:false never establish owner authority.
 * Confirmation must name the exact field and value, in an explicit provenance record.
 */
export function resolveSaveRules(sources: Record<string,unknown>, confirmations: Record<string,{source:string;value:unknown;confirmed:boolean}> = {}): OwnerRule[] {
  const rules: OwnerRule[] = [];
  const visit = (value:unknown,path:string) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [key,v] of Object.entries(value)) visit(v,`${path}/${key.replaceAll("~","~0").replaceAll("/","~1")}`);
      return;
    }
    const c = confirmations[path];
    const confirmed = c?.confirmed === true && JSON.stringify(c.value)===JSON.stringify(value) && !!c.source;
    rules.push({id:path,source:confirmed?c.source:path,provenance:confirmed?"owner-confirmed":path.includes("pair_guidance")?"product-default":"unresolved",value});
  };
  for (const [source,value] of Object.entries(sources)) {
    if (/(?:^|\/)intent(?:\.json)?$/.test(source) && value && typeof value === "object") {
      const {decisions,...rest} = value as Record<string,unknown>;
      visit(rest,source);
      if (Array.isArray(decisions)) for (const d of decisions) {
        const id = `${source}/decisions/${d.id ?? rules.length}`;
        rules.push({kind:"recorded-decision",id,source:`${source}#${d.id ?? "decision"}: ${d.source ?? "unresolved"}`,provenance:"unresolved",value:d});
      }
    } else visit(value,source);
  }
  return rules;
}

/** Read confirmed authority from the saved project, never from a candidate's editable ledger. */
export async function readSaveRuleContext(project:string) {
  const {readFile,readdir}=await import("node:fs/promises");
  const {join}=await import("node:path");
  const sources:Record<string,unknown>={};
  const directory=".fabdesk/board/requirements";
  for(const file of await readdir(join(project,directory)).catch(()=>[]))
    if(file.endsWith(".json")) sources[`${directory}/${file}`]=JSON.parse(await readFile(join(project,directory,file),"utf8"));
  const intent=".fabdesk/board/review/intent.json";
  const text=await readFile(join(project,intent),"utf8").catch((e:NodeJS.ErrnoException)=>{if(e.code!=="ENOENT")throw e;return null;});
  if(text!==null) sources[intent]=JSON.parse(text);
  const confirmations=await readFile(join(project,".fabdesk/board/save-rule-provenance.json"),"utf8").then(JSON.parse,(e:NodeJS.ErrnoException)=>{if(e.code!=="ENOENT")throw e;return {};});
  return {sources,rules:resolveSaveRules(sources,confirmations)};
}
