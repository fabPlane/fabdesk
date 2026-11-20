import type { OwnerRule } from "./evaluate";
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
