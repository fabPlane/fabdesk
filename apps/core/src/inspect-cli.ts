import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { inspectBoardFile } from "@fabdesk/tools";

const usage = `Read a saved PCB as JSON. No daemon, credentials, report writes or DRC.
fabpcb inspect [--board board.kicad_pcb] [--net NAME] [--ref REF] [--pad REF.PAD]
Repeat selectors for their union. Nets include straight segments and vias. Arc and zone nets are flagged.
Coordinates use KiCad board mm. Land dimensions are local mm, angles absolute degrees. Net assignments do not prove connectivity.
fabpcb inspect --request @query.json
JSON accepts nets, references, pads, pinChecks, mating and pathPairs (same fields as MCP).
Example: {"pads":["J1.1"],"pinChecks":[{"pad":"U1.1","net":"GND"}]}
Example: {"pathPairs":[{"p":"P","n":"N","pPads":["J1.1","U1.1"],"nPads":["J1.2","U1.2"],"viaMm":1.6}]}
Exit 0 means measured. Inspect unknown and mismatch results separately.\n`;

export async function inspectCli(args: string[]) {
  try {
    const { values } = parseArgs({
      args,
      options: {
        board: { type: "string" },
        request: { type: "string" },
        help: { type: "boolean" },
        net: { type: "string", multiple: true },
        ref: { type: "string", multiple: true },
        pad: { type: "string", multiple: true },
      },
    });
    if (values.help) {
      process.stdout.write(usage);
      return 0;
    }
    if (values.request !== undefined && (values.net || values.ref || values.pad))
      throw Error("Use either --request or individual selectors");
    const query =
      values.request === undefined
        ? { nets: values.net, references: values.ref, pads: values.pad }
        : JSON.parse(
            values.request.startsWith("@")
              ? await readFile(values.request.slice(1), "utf8")
              : values.request,
          );
    const file = values.board ?? "board.kicad_pcb";
    const result = inspectBoardFile(await readFile(file), query);
    process.stdout.write(JSON.stringify(result) + "\n");
    return 0;
  } catch (e) {
    process.stderr.write(
      JSON.stringify({ error: e instanceof Error ? e.message : String(e) }) + "\n",
    );
    return 2;
  }
}
