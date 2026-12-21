/**
 * KiCad findings of two boards lined up one to one: which findings of the second board KiCad also reported on the first
 * (same type, same semantic items (UUIDs survive moves)), which are new, and which cannot be told apart. A measurement, no verdict.
 */
import { createHash } from "node:crypto";
import type { NativeFinding } from "./edit/native-cleanup";
export const hashSaveInput = (value: unknown): string => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>[k,canonical(x)]));
  return v;
}
const maskedDescription = (text: string | undefined) => (text ?? "").replace(/[a-f0-9]{8}-[a-f0-9-]{27,}/gi,"<uuid>");
const items = (f: NativeFinding) => f.items ?? [];
// Description retains pad/reference, layer, net and geometry; no count/class-only matches.
const semantic = (i: NonNullable<NativeFinding["items"]>[number]) => [i.net ?? /\[([^\]]+)\]/.exec(i.description ?? "")?.[1] ?? "", i.layer ?? "", i.layers ?? [], maskedDescription(i.description)];
function match(a: NativeFinding,b: NativeFinding): "yes" | "no" | "uncertain" {
  if (a.type !== b.type || maskedDescription(a.description) !== maskedDescription(b.description)) return "no";
  if (!a.type || !items(a).length || !items(b).length) return "uncertain";
  if (items(a).length !== items(b).length) return "no";
  const remaining = [...items(a)];
  let uncertain = false;
  for (const i of items(b)) {
    const j = remaining.findIndex(x => {
      const located = x.pos && i.pos && Math.hypot(x.pos.x-i.pos.x,x.pos.y-i.pos.y) <= 0.01;
      const identity = i.uuid && x.uuid === i.uuid && JSON.stringify(semantic(x)) === JSON.stringify(semantic(i));
      const described = (i.description || i.net) && JSON.stringify(semantic(x)) === JSON.stringify(semantic(i));
      return i.uuid && x.uuid ? !!identity : !!located && !!described;
    });
    if (j < 0) {
      if (!i.pos || (!i.uuid && !i.description && !i.net)) uncertain = true;
      else return "no";
    } else remaining.splice(j,1);
  }
  return uncertain ? "uncertain" : "yes";
}
/** One-to-one matching preserves multiplicity; ambiguous matches are never silently inherited. */
export function compareNativeFindings(before: NativeFinding[], after: NativeFinding[]) {
  const available = new Set(before.map((_,i)=>i)), added: NativeFinding[] = [], uncertain: NativeFinding[] = [];
  for (const f of after) {
    const yes = [...available].filter(i=>match(before[i]!,f)==="yes");
    if (yes.length === 1) available.delete(yes[0]!);
    else if (yes.length > 1 && yes.every(i=>hashSaveInput(before[i])===hashSaveInput(before[yes[0]!]))) available.delete(yes[0]!);
    else if (yes.length > 1 || [...available].some(i=>match(before[i]!,f)==="uncertain")) uncertain.push(f);
    // nothing of this type was reported before: it is new, however weakly its items are identified
    else if (![...available].some(i=>before[i]!.type === f.type)) added.push(f);
    else if (!f.type || !items(f).length || items(f).some(i=>!i.pos || (!i.uuid && !i.description && !i.net))) uncertain.push(f);
    else added.push(f);
  }
  return { added, uncertain };
}
