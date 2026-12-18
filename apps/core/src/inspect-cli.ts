import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { inspectBoardFile } from "@fabdesk/tools";

const usage = `Read a saved PCB as JSON. No daemon, credentials, report writes or DRC.
fabpcb inspect [--board board.kicad_pcb] [--all] [--net NAME] [--ref REF] [--pad REF.PAD]
fabpcb inspect --from J1.1 --to U1.2 [--via-mm 1.6]
Measure a single routed path between pad centers. Branches are separate. Via length defaults to zero.
--all includes every component, pad, straight segment and via. Redirect large results to a file.
Repeat selectors for their union. Nets include straight segments and vias. Arc and zone nets are flagged.
Coordinates use KiCad board mm. Land dimensions are local mm, angles absolute degrees. Net assignments do not prove connectivity.
fabpcb inspect --request @query.json
JSON accepts all (boolean), nets, references, pads, pinChecks, mating, pathPairs and paths.
Example: {"paths":[{"from":"J1.1","to":"U1.2","viaMm":1.6}]}
Example: {"pads":["J1.1"],"pinChecks":[{"pad":"U1.1","net":"GND"}]}
Example: {"pathPairs":[{"p":"P","n":"N","pPads":["J1.1","U1.1"],"nPads":["J1.2","U1.2"],"viaMm":1.6}]}
Exit 0 means measured. Inspect unknown and mismatch results separately.\n`;

export async function inspectCli(args: string[]) {
  try {
    const { values } = parseArgs({
      args,
      options: {
        all: { type: "boolean" },
        board: { type: "string" },
        request: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        "via-mm": { type: "string" },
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
    const measuring =
      values.from !== undefined || values.to !== undefined || values["via-mm"] !== undefined;
    if (measuring && (!values.from || !values.to))
      throw Error("Provide both --from REF.PAD and --to REF.PAD");
    const allowance = values["via-mm"];
    if (allowance !== undefined && !allowance.trim()) throw Error("Expected a number for --via-mm");
    if (values.request !== undefined && (values.all || values.net || values.ref || values.pad || measuring))
      throw Error("Use either --request or individual selectors");
    const query =
      values.request === undefined
        ? {
            all: values.all,
            nets: values.net,
            references: values.ref,
            pads: values.pad,
            ...(measuring
              ? { paths: [{ from: values.from, to: values.to, viaMm: Number(allowance ?? 0) }] }
              : {}),
          }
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
