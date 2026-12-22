import type { ProjectBomLine } from "./parts";

/** Saved-source coverage, separate from electrical parity, purchasing or release readiness. */
export interface BomSourceCoverage {
  sourceId: string | null;
  name: string;
  directory: string;
  instanceIds: string[];
  multiplier: number;
  status:
    | "native-schematic"
    | "saved-schematic"
    | "saved-netlist"
    | "pcb-inventory"
    | "missing-schematic"
    | "unavailable"
    | "failed"
    | "unused";
  componentCount: number;
  reason?: string;
  sourceRevision?: string;
  /** Exact files used for this board's component list, not supplier/catalog sources. */
  sourceFiles?: Array<{ path: string; sha256: string }>;
}

export interface ProjectBomSnapshot {
  variant?: string | null;
  contract: "fabplane.project-bom.v1";
  projectId: string;
  manifestSha256: string | null;
  revision: string;
  capturedAt: string;
  lines: ProjectBomLine[];
  coverage: BomSourceCoverage[];
  complete: boolean;
  inputs: Array<{ path: string; sha256: string }>;
  absentInputs: string[];
  notes: string[];
}
