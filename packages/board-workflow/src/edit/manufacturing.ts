/** One manufacturing delta measurement shared by proof and adoption. */
import { classifyVias } from "../release/viaproc";
export function manufacturingChanges(beforeText:string, afterText:string, acceptance?:unknown, context?:{candidate?:string;workspace?:string}): Array<{subject:string;detail:string}> {
 const previousVias=classifyVias(beforeText), candidateVias=classifyVias(afterText);
  const identity = (v: (typeof candidateVias)[number]) => v.uuid ?? `${v.net}@${v.xy.join(",")}`;
  const old = new Map(previousVias.map((v) => [identity(v), v]));
  // A via in the same pads on the same net counts as the one that was already there: a reroute that rips and recreates
  // it gives it a new uuid but adds nothing to the manufacturing process.
  const landsKey = (v: (typeof candidateVias)[number]) => `${v.net}|${v.in_component_lands.join(",")}`;
  const before = new Map<string, number>();
  for (const v of previousVias) if (v.in_component_lands.length) before.set(landsKey(v), (before.get(landsKey(v)) ?? 0) + 1);
  const inPad = candidateVias.filter(v => v.in_component_lands.length);
  const kept = new Set(inPad.filter(v => old.get(identity(v))?.in_component_lands.length));
  for (const v of kept) before.set(landsKey(v), Math.max(0, (before.get(landsKey(v)) ?? 0) - 1));
  const newInPad = inPad.filter(v => {
    if (kept.has(v)) return false;
    const left = before.get(landsKey(v)) ?? 0;
    if (left > 0) { before.set(landsKey(v), left - 1); return false; }
    return true;
  });
  const newProcess = candidateVias.filter(
    (v) =>
      (v.native_filling && !old.get(identity(v))?.native_filling) ||
      (v.native_capping && !old.get(identity(v))?.native_capping),
  );
  const rules = (acceptance as {manufacturing_rules?:Record<string,unknown>} | undefined)?.manufacturing_rules;
  const allowed = (v:unknown) => !!v && typeof v === "object" && (v as {allow?:boolean}).allow === true && typeof (v as {basis?:string}).basis === "string" && !!(v as {basis:string}).basis.trim();
  const findings: Array<{subject:string;detail:string}> = [];
  for (const [key, vias] of [["via_in_pad",newInPad],["filled_capped_vias",newProcess]] as const)
    if (vias.length && !allowed(rules?.[key])) findings.push({subject:key, detail:
      `${vias.length} ${key === "via_in_pad" ? "new via(s) in solder pads" : "via(s) add filled/capped fabrication attributes"}; require manufacturing_rules.${key} {allow:true,basis:"engineering reason"}: ${vias.map(v=>`${identity(v)} (${v.in_component_lands.join(", ")})`).join("; ")}. ${context?.candidate ? `Fix: board_edit ${JSON.stringify({mode:"proof",candidate:context.candidate,plan:{id:"ORIGINAL_PLAN"},draw:{deleteIds:vias.map(v=>identity(v))}})} to remove the named vias, then draw replacements; or re-apply with plan.stack.acceptance.manufacturing_rules.${key}.` : `Fix: move/remove the named vias in a copy of the bench board using project_read_file/project_write_file, then board_route ${JSON.stringify({action:"accept",workspace:context?.workspace??"WORKSPACE",candidate:"REPAIRED_FOLDER",adopt:false})} and board_route ${JSON.stringify({action:"validate",workspace:context?.workspace??"WORKSPACE"})}; or project_write_file the justified manufacturing_rules.${key} requirement in .fabdesk/board/requirements/acceptance.json and board_route action revalidate on this workspace.`}`});
 return findings;
}
