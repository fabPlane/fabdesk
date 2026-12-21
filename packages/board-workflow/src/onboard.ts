/** Legacy onboarding records: read only. No generation or confirmation. */
import { join } from 'node:path';
import { boardHome, readJsonOrNull } from './files';
export interface OnboardRecord {
  source: string;
  /** The onboarded board, project-relative with "/"; absent in old records. */
  pcb?: string;
  at: string;
  decided: string[];
  review: string[];
  fixed: string[];
  counts: {
    footprints: number;
    fixed: number;
    movable: number;
    nets: number;
    pairs: number;
    classes: number;
    layers: string[];
    planes: string[];
  };
  /** Hash of the board, schematics and project settings as onboarded (the baseline key). */
  boardHash: string;
  designHash: string;
  confirmed: boolean;
}

export async function readOnboardRecord(dir: string): Promise<OnboardRecord | null> {
 return readJsonOrNull<OnboardRecord>(join(boardHome(dir), 'onboard.json'));
}
