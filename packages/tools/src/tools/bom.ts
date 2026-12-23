import { BomSyncOptions } from "@fabdesk/protocol";
import { defineTool } from "../registry";
import { readProjectBom } from "../project-bom";
import { ok } from "./common";

export const bom_read = defineTool({
  name: "bom_read",
  toolset: "project",
  title: "Read project BOM",
  description:
    "Read a captured project BOM from each declared board source’s native schematic and explicit physical instances, plus project hardware. Missing sources and netlist-only coverage stay explicit. Does not alter native sources or claim electrical parity.",
  inputSchema: { variant: BomSyncOptions.shape.variant },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  longRunning: true,
  handler: async ({ variant }, ctx) => {
    const snapshot = await readProjectBom(ctx, variant ? { variant } : {});
    return ok(
      `${snapshot.lines.length} BOM lines. ${snapshot.complete ? "Native schematic coverage complete" : "Coverage needs review"}; electrical checks remain separate.`,
      snapshot,
    );
  },
});
