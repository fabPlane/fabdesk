/** Compatibility entry point: operation scoring never changes native rules. */
import type { Requirements } from './requirements';
export async function applyProjectRules(_dir: string, _pcb: string, _req?: Requirements | null): Promise<{changed:boolean;text:string}|null> {
 return {changed:false,text:'native project rules kept; no automatic rule changes'};
}
