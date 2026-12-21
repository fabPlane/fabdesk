import { mkdtemp, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

type Variant = { tiltX?:number; flipY?:boolean; socket?: {x:number;y:number;rotationDeg:number}; ref?:string; declared: string; path: string; placement?: readonly [number,number,number,number] };
export type ModelVariants = ReadonlyMap<number, Variant>;
function partClause(variant: Variant) {
  const [x,y,z,angle] = variant.placement!;
  return `(model ${JSON.stringify(variant.path.replaceAll("\\", "/"))} (offset (xyz ${x} ${y} ${z})) (scale (xyz 1 1 1)) (rotate (xyz ${variant.tiltX===-90?-90:0} ${variant.flipY?180:0} ${angle})))`;
}
/** Replace paths or a matched default model clause in the disposable export copy. */
export function rewriteModelPaths(text: string, resolvePath: (declared: string) => string | null, variants?: ModelVariants): string {
  const frames: Array<{ head: string; atoms: number; start: number; replacement?: string }> = [];
  const changes: Array<{ start: number; end: number; value: string }> = [];
  const resolved = new Map<string, string | null>();
  let footprint = -1;
  const tokens = /"(?:\\.|[^"\\])*"|\(|\)|[^\s()"]+/g;
  for (const token of text.matchAll(tokens)) {
    const value = token[0];
    if (value === "(") { frames.push({ head: "", atoms: 0, start: token.index }); continue; }
    if (value === ")") {
      const closed=frames.pop();
      if (closed?.replacement) changes.push({start:closed.start,end:token.index+1,value:closed.replacement});
      if (closed?.head === "footprint" && frames.at(-1)?.head === "kicad_pcb") {
        const variant=variants?.get(footprint);
        if (!variant?.socket && variant?.placement && !variant.declared) changes.push({start:token.index,end:token.index,value:" "+partClause(variant)});
      }
      if(closed?.head==="kicad_pcb"&&!frames.length){
        for(const variant of variants?.values()??[])if (variant.socket && variant.placement && variant.ref && /^[a-z0-9_-]+$/i.test(variant.ref)) {
          const {x,y,rotationDeg}=variant.socket;
          changes.push({start:token.index,end:token.index,value:` (footprint "Preview:Module" (layer "F.Cu") (at ${x} ${y} ${rotationDeg}) (property "Reference" "${variant.ref}" (at 0 0) (layer "F.Fab") (hide yes)) ${partClause(variant)})`});
        }
      }
      continue;
    }
    const frame = frames.at(-1);
    if (!frame) continue;
    if (frame.atoms++ === 0) {
      frame.head = value;
      if (value === "footprint" && frames.at(-2)?.head === "kicad_pcb") footprint++;
      continue;
    }
    if (frame.head !== "model" || frame.atoms !== 2 || frames.at(-2)?.head !== "footprint" || frames.at(-3)?.head !== "kicad_pcb" || !value.startsWith('"')) continue;
    const declared = value.slice(1, -1).replace(/\\(.)/g, "$1");
    if (!resolved.has(declared)) resolved.set(declared, resolvePath(declared));
    const variant = variants?.get(footprint);
    if (variant?.placement && variant.declared === declared) {
      frame.replacement = partClause(variant);
      continue;
    }
    const path = variant?.declared === declared ? variant.path : resolved.get(declared);
    if (path && path !== declared) changes.push({ start: token.index, end: token.index + value.length, value: JSON.stringify(path.replaceAll("\\", "/")) });
  }
  for (const change of changes.reverse()) text = text.slice(0, change.start) + change.value + text.slice(change.end);
  return text;
}

/** Export-only copy; keep the native PCB and its custom model transforms byte-for-byte intact. */
export async function withModelBoard<T>(board: string, resolvePath: (declared: string) => string | null, run: (board: string) => Promise<T>, prepareVariants?: (text: string, scratch: string) => Promise<ModelVariants>): Promise<T> {
  const original = await readFile(board, "utf8");
  const scratch = await mkdtemp(join(tmpdir(), "fabdesk-model-paths-")), path = join(scratch, basename(board));
  try {
    const variants = await prepareVariants?.(original, scratch);
    const rewritten = rewriteModelPaths(original, resolvePath, variants);
    if (rewritten === original) return await run(board);
    await writeFile(path, rewritten);
    // Preserve project variables/settings when the native CLI opens the temporary PCB.
    if (/\.kicad_pcb$/i.test(board)) await copyFile(board.replace(/\.kicad_pcb$/i, ".kicad_pro"), path.replace(/\.kicad_pcb$/i, ".kicad_pro")).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
    return await run(path);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
