import { capabilityScore } from "../capability-ranking";
import { ToolError, ToolRegistry, type ToolDef } from "../registry";

/** The MCP list carries a short decision cue. Full descriptions remain available
 * through project_status and the CLI, including inside network-isolated sessions. */
const cues: Record<string, string> = {
  fabplane_status:
    "Runtime mode, access, project and engine/cloud readiness. Works offline.",
  read_guide:
    "Runtime-aware workflow guide by topic. Works offline without a project.",
  project_status:
    "Project files, tools and DRC changes. Pass help for usage or examples.",
  pcb_inspect:
    "Board geometry, pads, rules, nets, lengths, vias or mechanical coverage.",
  schematic_inspect:
    "Sheets, firmwareMcu straps and wiring. Use traces alone for fitted R/L/FB paths.",
  bom_extract:
    "Read-only BOM or PCB board inventory with source coverage, repeat instances and DNP exclusions.",
  board_check:
    "DRC, parity, ERC, lint, intent rules, rails, drillProfile limits and camDir readback. drc=false for mating or pinChecks only.",
  part_describe:
    "Pins, PDF citations and LCSC stock. Check compatibility or batch up to 25 IDs.",
  schematic_edit:
    "Edit symbols, sheets, buses or wiring. Use moveConnected or cleanup alone.",
  circuit_build:
    "Compile netlist to schematic and PCB. Saves inline source. Try showSchema or validateOnly.",
  pcb_update_from_schematic:
    "Sync PCB. Use dryRun with preview for missing poses and collisions.",
  pcb_place:
    "Place or flip in mm, check geometry or clear stale fan-out. Unlock first.",
  pcb_outline:
    "Create Edge.Cuts or resize with edge IDs and source hash from pcb_inspect.",
  pcb_copper:
    "Tracks, vias, zones, keepouts, graphics and text. candidateFile for waypoints, removeNets to reroute.",
  board_eco:
    "Preview schematic and PCB edits. apply checks a candidate, adopt commits it.",
  board_silk:
    "Check, solve or render silk. Review before adoption.",
  board_route:
    "Route, repair, adopt, unroute or diagnose opens. action=measure with pathPairs for skew (no DRC).",
  job_control: "List, inspect, wait for or cancel project jobs.",
  render_view: "Render PCB, schematic, 3D or handoff views.",
  board_export:
    "CAM, BOM/CPL, ODB++, IPC-2581, variants and DFM audits.",
  board_revision:
    "Save, compare or restore checkpoints. Diff git refs or revisions.",
};

export function conciseTool(def: ToolDef): ToolDef {
  return { ...def, description: cues[def.name] ?? def.description };
}

// Examples are hints, never dispatched. Validate them against the live schemas in tests.
export const examples: Record<string, Record<string, unknown>> = {
  "board_check.lint": {lint:{ground:"GND",fanout:["U1"],under:["L1"]}},
  "schematic_inspect.firmwareMcu": {firmwareMcu:"U1"},
  "pcb_place.relative": {relative:[{kind:"decoupling",reference:"C1",anchor:"U1",pin:"8",ground:"GND"}]},
  "part_describe.datasheet": {datasheet:{path:"parts/U1.pdf",page:3}},
  "board_export.variant": {target:"ipc2581",variant:"production"},
  "board_check.camDir": { camDir: "exports/cam", railAmps: { VCC: 1 } },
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
  if (query === "intent") return [
    "Save confirmed constraints beside the PCB as <stem>.intent.json. Use exact net names and cite sources. Omit unknowns. Example only:",
    JSON.stringify({source:"User brief", railAmps:{VCC:1}, minWidthMm:{VCC:0.4}, drillProfile:"jlcpcb-2layer-1oz",
      pairs:[{p:"D+",n:"D-",maxSkewMm:0.3,impedanceOhms:90}],
      rules:[{kind:"supply",ref:"U1",pin:"8",net:"VCC",volts:3.3,maxV:3.6,source:"U1 datasheet §4"}],
      requirements:[{source:"U1 datasheet §4",requirement:"Verify bypass loop"}]}),
    "Run board_check. board_route action=repair stages up to three passes for shorts, opens or width/skew violations. Recheck after adoption.",
  ].join("\n");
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
