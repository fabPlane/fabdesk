/**
 * A supplier-stack / rule plan applied to a candidate (the toolkit's `flow/stack_plan.py`, line for line): class
 * updates, classes split off for named nets or pairs, an acceptance merge and named key removals in acceptance.json,
 * dielectric epsilon_r in the board's stackup, named via removals (each with its engineering reason), and optionally
 * the whole board taken from another file (`copper_source`, a bench result). Circuit and poses are kept; route repairs
 * are bench steps, never coordinates in this plan.
 */
import { kid, parseSexpr, topLevelSpans } from "../sexpr";
import { EditStop } from "./sch";

export interface StackSpec {
  /** Setup sections imported from copper_source; outline and graphics remain protected. */
  board_setup?: {sections: Array<"stackup" | "thickness" | "fabrication">; reason: string};
  /** Stackup layer name ("dielectric 1") -> {er}: its epsilon_r. */
  dielectrics?: Record<string, { er: number }>;
  /** A project board file whose copper (the whole file) replaces the board first: a bench result to adopt. */
  copper_source?: string;
  /** Vias removed by uuid and net, each with the engineering reason. */
  remove_vias?: Array<{ uuid: string; net: string; reason: string }>;
}

const fail = (m: string): never => {
  throw new EditStop(`FAIL stack: ${m}`);
};

const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The board half of stack_plan.main (after any copper_source copy): named via removals, then dielectric epsilon_r. */
export function stackBoard(text: string, spec: StackSpec): { text: string; removed_vias: Array<{ uuid: string; net: string; reason: string }> } {
  for (const item of spec.remove_vias ?? []) {
    if (!item.reason) fail("via cleanup needs an engineering reason");
    const m = topLevelSpans(text, "via").filter((s) => {
      const b = text.slice(s.start, s.end);
      return b.includes(`(uuid "${item.uuid}")`) && b.includes(`(net "${item.net}")`);
    });
    if (m.length !== 1) fail(`via identity is not unique: ${JSON.stringify(item)} (${m.length} matches)`);
    text = text.slice(0, m[0]!.start) + text.slice(m[0]!.end);
  }
  for (const [key, material] of Object.entries(spec.dielectrics ?? {})) {
    const re = new RegExp(`(\\(layer "${reEsc(key)}"[\\s\\S]*?\\(epsilon_r )([\\d.]+)(\\))`);
    const m = re.exec(text);
    if (!m) return fail(`missing dielectric ${key}`);
    text = text.slice(0, m.index) + m[1]! + String(material.er) + m[3]! + text.slice(m.index + m[0].length);
  }
  return { text, removed_vias: spec.remove_vias ?? [] };
}

/** Nets whose copper a stack plan's own via removals touch. */
export const stackViaNets = (spec: StackSpec): string[] => [...new Set((spec.remove_vias ?? []).map((v) => v.net))].sort();

/** The board's stackup list text, when it has one (`(setup ... (stackup ...))`). */
export function stackupText(text: string): string | null {
  const setup = topLevelSpans(text, "setup")[0];
  if (!setup) return null;
  const body = text.slice(setup.start, setup.end);
  const i = body.search(/\(stackup[\s)]/);
  if (i < 0) return null;
  let depth = 0;
  let inStr = false;
  for (let j = i; j < body.length; j++) {
    const ch = body[j]!;
    if (inStr) {
      if (ch === "\\") j++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return body.slice(i, j + 1);
  }
  return null;
}

/** `text` with its stackup list replaced by `stackup` (a no-op when either has none). */
export function withStackup(text: string, stackup: string): string {
  const cur = stackupText(text);
  if (cur === null) return text;
  const setup = topLevelSpans(text, "setup")[0]!;
  const at = text.indexOf(cur, setup.start);
  return text.slice(0, at) + stackup + text.slice(at + cur.length);
}

/** Dielectric epsilon_r per stackup layer (for the impact report). */
export function dielectricsOf(text: string): Record<string, string> {
  const s = stackupText(text);
  if (!s) return {};
  const out: Record<string, string> = {};
  for (const l of parseSexpr(s).slice(1)) {
    if (!Array.isArray(l) || l[0] !== "layer") continue;
    const e = kid(l, "epsilon_r");
    if (e) out[String(l[1])] = String(e[1]);
  }
  return out;
}

/** Carry declared setup through IPC, which only applies board items. */
export function withDeclaredSetup(target:string, candidate:string, spec:StackSpec):string {
  const sections=spec.board_setup?.sections ?? [];
  if (sections.includes("stackup")) {
    const stack=stackupText(candidate);
    if (stack && !stackupText(target)) {
      const setup=topLevelSpans(target,"setup")[0];
      target=setup ? target.slice(0,setup.end-1)+stack+target.slice(setup.end-1) : target.replace(/\)\s*$/,`(setup ${stack}))`);
    }
  }
  if (sections.includes("thickness")) {
    const src=topLevelSpans(candidate,"general")[0], dst=topLevelSpans(target,"general")[0];
    const thickness=(src && /\(thickness\s+[^)]+\)/.exec(candidate.slice(src.start,src.end))?.[0]) || "(thickness 1.6)";
    if (!dst) target=target.replace(/\)\s*$/,`(general ${thickness}))`);
    if (dst && thickness) {
      const block=target.slice(dst.start,dst.end);
      const next=/\(thickness\s+[^)]+\)/.test(block) ? block.replace(/\(thickness\s+[^)]+\)/,thickness) : block.slice(0,-1)+thickness+")";
      target=target.slice(0,dst.start)+next+target.slice(dst.end);
    }
  }
  if (sections.includes("fabrication")) {
    const keys=["pad_to_mask_clearance","solder_mask_min_width","pad_to_paste_clearance","pad_to_paste_clearance_ratio","allow_soldermask_bridges_in_footprints","tenting","covering","plugging","capping","filling","zone_defaults"];
    if (!topLevelSpans(target,"setup").length) target=target.replace(/\)\s*$/,"(setup))");
    const src=topLevelSpans(candidate,"setup")[0], dst=topLevelSpans(target,"setup")[0];
    if (dst) {
      let block=target.slice(dst.start,dst.end);
      const source=src ? candidate.slice(src.start,src.end) : "(setup)";
      for (const key of keys) {
        for (const span of topLevelSpans(block,key).reverse()) block=block.slice(0,span.start)+block.slice(span.end);
        const spans=topLevelSpans(source,key);
        block=block.slice(0,-1)+spans.map(s=>source.slice(s.start,s.end)).join("\n")+")";
      }
      target=target.slice(0,dst.start)+block+target.slice(dst.end);
    }
  }
  return target;
}
