import { capabilityScore } from "../capability-ranking";
import { ToolError, ToolRegistry, type ToolDef } from "../registry";

/** The MCP list carries a short decision cue. Full descriptions remain available
 * through project_status and the CLI, including inside network-isolated sessions. */
const cues: Record<string, string> = {
  project_status:
    "Project files, tools, last DRC and baseline changes. Pass help for usage or examples without inspecting the project.",
  pcb_inspect:
    "Query saved board geometry, pads, outlines, rules, net islands, lengths, vias or mechanical coverage.",
  schematic_inspect:
    "Inspect sheets or filtered symbols and wires. Use traces alone to follow pins through fitted R/L/FB parts.",
  board_check:
    "KiCad DRC, parity, ERC and drill screening (drillProfile for limits). Use drc=false for only mating (pad centers, axes, rigid fit) or pinChecks (nets, resistors).",
  part_describe:
    "Inspect symbol pins or footprint geometry by library ID. Check pin-to-pad compatibility or batch up to 25 IDs.",
  schematic_edit:
    "Atomically edit native schematic symbols, wiring, labels and annotations. Can register local libraries.",
  circuit_build:
    "Compile a netlist to schematic and PCB. Inline source is saved. Use showSchema for an example or validateOnly to check first.",
  pcb_update_from_schematic:
    "Sync schematic to PCB. Use dryRun with preview to check missing footprint poses and collisions.",
  pcb_place:
    "Move, flip or rotate footprints in mm. Check geometry or remove stale fan-out. Unlock explicitly before moving locked parts.",
  pcb_outline:
    "Create rectangular or polygon Edge.Cuts, or resize using edge IDs and the source hash from pcb_inspect.",
  pcb_copper:
    "Edit tracks, vias, zones, keepouts, graphics or text. Use candidateFile for waypoint paths, removeNets for reroutes.",
  board_eco:
    "Preview a coordinated schematic and board edit. apply builds a DRC-checked candidate, adopt commits it.",
  board_silk:
    "Check, solve or render silkscreen placement and clearance. Review the candidate before adoption.",
  board_route:
    "Route, adopt, unroute or diagnose opens. Measure pin paths and skew with action=measure and pathPairs (no DRC).",
  job_control: "List, inspect, wait for or cancel project jobs.",
  render_view: "Render PCB, schematic, 3D or handoff views. Use inlineImage=false for paths only.",
  board_export:
    "Export saved manufacturing files, BOM, placements or stencils. Use pos with includeJlcPos for assembly overlays.",
  board_revision:
    "Save, compare or restore native checkpoints. Compare suggests focused checks. Diff git refs or saved revisions.",
};

export function conciseTool(def: ToolDef): ToolDef {
  return { ...def, description: cues[def.name] ?? def.description };
}

// Examples are hints, never dispatched. Validate them against the live schemas in tests.
export const examples: Record<string, Record<string, unknown>> = {
  "board_check.drillProfile": { drillProfile: "jlcpcb-multilayer-1oz" },
  "board_check.mating": {
    mating: [
      {
        ref: "J1",
        side: "F.Cu",
        toleranceMm: 0.01,
        pads: [
          { pad: "1", x: 10, y: 5, axisDeg: 90 },
          { pad: "2", x: 12, y: 5, axisDeg: 90 },
        ],
      },
    ],
  },
  "board_check.pinChecks": { pinChecks: [{ pad: "U1.3", through: ["R2"], net: "+3V3" }] },
  "schematic_inspect.traces": { traces: [{ pin: "U1.18", targetNet: "+5V" }] },
  "board_route.pathPairs": {
    action: "measure",
    pathPairs: [{ p: "D+", n: "D-", pPads: ["J1.1", "R1.1"], nPads: ["J1.2", "R2.1"] }],
  },
  "pcb_update_from_schematic.preview": {
    dryRun: true,
    preview: [
      {
        ref: "J1",
        libraryFile: "Local.pretty/Port.kicad_mod",
        x: 10,
        y: 5,
        rotation: 90,
        side: "F",
      },
    ],
  },
};

export function toolHelp(query: string, defs: readonly ToolDef[]) {
  const [name, field, ...rest] = query.split(".");
  const def = defs.find((t) => t.name === name);
  if (!def) {
    const matches = defs
      .map((t) => ({ t, score: capabilityScore(query, t) }))
      .filter((m) => m.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3)
      .map(({ t }) => `${t.name} — ${conciseTool(t).description}`);
    return matches.join("\n") || "No matching PCB tool. Try a tool name or keywords.";
  }
  const lines = [`${name} — ${def.description}`];
  if (field !== undefined) {
    const schema = new ToolRegistry([def]).jsonSchema(def);
    const properties = schema["properties"] as Record<string, unknown>;
    if (rest.length || !Object.hasOwn(properties, field))
      throw new ToolError(
        `Unknown input. Choose from ${Object.keys(properties).join(", ")}`,
        "invalid_args",
      );
    lines.push(`${field} ${JSON.stringify(properties[field])}`);
  }
  for (const [key, example] of Object.entries(examples)) {
    if (field === undefined ? key.startsWith(name + ".") : key === query)
      lines.push(`Example ${name} ${JSON.stringify(example)}`);
  }
  return lines.join("\n");
}
