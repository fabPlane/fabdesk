import type { NetlistFile } from "@fabdesk/protocol";

/**
 * How the netlist source states the two things ERC otherwise fails a generated schematic on. Shown
 * with a build the ERC gate rejected: the compiler's message names the markers, not the fix.
 */
export const ERC_SOURCE_HINT =
  'The build runs ERC on the generated schematic and rejects it on any error. An unused pin needs an entry in netlist.noConnects: [{"ref": "U1", "pin": "7"}] (pins of the no-connect type need none). A rail whose pins are all power inputs or passives (fed through an inductor, a ferrite bead or a connector) needs a power flag: a component {"ref": "#FLG01", "value": "PWR_FLAG", "footprint": "", "libSource": {"lib": "power", "part": "PWR_FLAG"}} with its pin 1 on that net. Two outputs on one net (for example a sensor\'s two SDO pins) need series resistors or a different part.';

/** The source hint for a build ERC rejected, else nothing. */
export function ercSourceHelp(errors: ReadonlyArray<{ type?: string }>): string | undefined {
  return errors.some(({ type }) => type === "erc_errors") ? ERC_SOURCE_HINT : undefined;
}

/** Selected compiler-path help; not injected into general project guidance. */
export const COMPILER_SOURCE_GUIDE = {
  contract: "fabdesk.compiler-source-guide/1.0.0",
  format: "netlist-json",
  required: {
    netlist: "Object containing components and nets arrays.",
    components:
      "Each component needs ref, value, footprint, and libSource: {lib, part} for schematic generation. Use exact KiCad library identifiers.",
    nets: "Each net needs name and nodes: [{ref, pin}]. Pin numbers are strings from the exact symbol; nodes are not strings or tuples.",
  },
  optional:
    "board may specify widthMm/heightMm, outline, copperLayers, rules and placements; libraries registers project libraries; netlist.noConnects explicitly marks unused pins; a power:PWR_FLAG component flags a rail no pin drives.",
  example: {
    netlist: {
      components: [
        {
          ref: "R1",
          value: "1k",
          footprint: "Resistor_SMD:R_0805_2012Metric",
          libSource: { lib: "Device", part: "R" },
        },
        {
          ref: "R2",
          value: "2k",
          footprint: "Resistor_SMD:R_0805_2012Metric",
          libSource: { lib: "Device", part: "R" },
        },
      ],
      nets: [
        {
          name: "A",
          nodes: [
            { ref: "R1", pin: "1" },
            { ref: "R2", pin: "1" },
          ],
        },
        {
          name: "B",
          nodes: [
            { ref: "R1", pin: "2" },
            { ref: "R2", pin: "2" },
          ],
        },
      ],
    },
    board: { widthMm: 20, heightMm: 15 },
  } satisfies NetlistFile,
  limitation:
    "This two-resistor example illustrates the input format, not the requested circuit. Schema validity does not establish electrical correctness, routing, or release readiness.",
} as const;

export function compilerSourceHelp(errors: ReadonlyArray<{ type?: string }>) {
  return errors.some(({ type }) =>
    ["missing_entrypoint", "json_syntax", "bad_shape"].includes(type ?? ""),
  )
    ? COMPILER_SOURCE_GUIDE
    : undefined;
}

export function formatCompilerSourceHelp(guide: typeof COMPILER_SOURCE_GUIDE): string {
  return [
    "Compiler source format (netlist-json):",
    ...Object.entries(guide.required).map(([field, rule]) => field + ": " + rule),
    guide.optional,
    "Example source (adapt to the requested design): " + JSON.stringify(guide.example),
    guide.limitation,
  ].join("\n");
}
