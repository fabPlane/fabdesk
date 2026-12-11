/** Compatibility shape for native KiCad proof facts. */

export interface Judgement {
  mode: "strict" | "no-regression";
  verdict: string;
  pass: boolean;
  /** Checks that fail now and passed before (no-regression), or every failing check (strict). */
  failing: string[];
  figures: { open: number | null; drc: Record<string, number>; a7: number | null; a8: number | null };
}

/** Native evidence is required; an acceptance summary is not native evidence. */
export { nativeProof as judge } from "../measurement";
