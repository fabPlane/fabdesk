import { BomSyncOptions } from "@fabdesk/protocol";
import { ApprovedParts } from "../bom-audit";
import { defineTool } from "../registry";
import { readProjectBom } from "../project-bom";
import { ok } from "./common";

export const bom_read = defineTool({
  name: "bom_read",
  toolset: "project",
  title: "Read project BOM",
  description:
    "Read a captured project BOM from each declared board source’s native schematic and explicit physical instances, plus project hardware. Missing sources and netlist-only coverage stay explicit. Does not alter native sources or claim electrical parity. Supply approvedParts to audit only listed lines by zero-based lineIndex against that list. See revision, coverage and excluded.items for scope. Approved and unapproved refer only to exact matches in the caller-supplied list. The audit takes no policy action and makes no claims about compatibility, stock, purchases or circuit safety.",
  inputSchema: { variant: BomSyncOptions.shape.variant, approvedParts: ApprovedParts.optional() },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
  longRunning: true,
  handler: async ({ variant, approvedParts }, ctx) => {
    const snapshot = await readProjectBom(ctx, {
      ...(variant ? { variant } : {}),
      ...(approvedParts ? { approvedParts } : {}),
    });
    return ok(
      `${snapshot.lines.length} BOM lines. ${snapshot.complete ? "Native schematic coverage complete" : "Coverage needs review"}; electrical checks remain separate.${approvedParts ? " Audit statuses refer only to the caller-supplied list. No policy action is taken." : ""}`,
      snapshot,
    );
  },
});
