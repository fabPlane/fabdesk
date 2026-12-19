/** Compatibility entry point: operation scoring never changes native rules. */
import type { OperationInputs } from './operation-input-types';
export async function applyProjectRules(_dir: string, _pcb: string, _req?: OperationInputs | null): Promise<{changed:boolean;text:string}|null> {
 return {changed:false,text:'native project rules kept; no automatic rule changes'};
}
