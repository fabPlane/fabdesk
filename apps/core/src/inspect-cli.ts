import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { KicadLibraryCatalog } from "./kicad-library-catalog";
import { boardGeometry, boardExperiment, inspectBoardFile, readPhotoReference } from "@fabdesk/tools";

const usage = `Read a saved PCB or photo reference as JSON. No daemon, credentials, report writes or DRC.
fabpcb inspect --photo PHOTO.png --calibration SPEC.json
Map measured landmarks and queries only. Specify side, mirrorX, toleranceMm and at least two
landmarks with imagePx and boardMm pairs. Two points cannot validate precision or distortion.
Use these two options alone. See packages/board-art/PHOTO-REFERENCE.md.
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
fabpcb inspect [--board FILE] --geometry [--net NAME] [--ref REF] [--pad REF.PAD]
GeoJSON polygons in local KiCad mm (X right, Y down). Check warnings for omissions.
Unfiltered includes Edge.Cuts, courtyards, pads, tracks, vias, drills and saved zones.
fabpcb inspect [--board BASE] --compare FILE [--compare FILE ...] [--intent FILE] [--all]
fabpcb inspect [--board FILE] --screen [--intent FILE] [--all]
Compare saved layouts or screen one board. Optional sourced intent JSON applies to all boards.
--all adds per-net copper, supply-pad proximity, pair and rail details. No automatic adoption.
fabpcb inspect --symbol Library:Name [--footprint Library:Name ...]
Batch local KiCad library data, pins, lands and datasheet references. Uses KICAD_SYMBOL_DIR and
KICAD_FOOTPRINT_DIR, without project table overrides. Missing IDs appear in missing.
Exit 0 means measured. Inspect unknown and mismatch results separately.\n`;

// main exits explicitly. Wait for every byte even when the reader is slower than the pipe.
function output(text: string) {
  return new Promise<void>((resolve, reject) => {
    process.stdout.write(text, (err) => (err ? reject(err) : resolve()));
  });
}

export async function inspectCli(args: string[]) {
  try {
    const { values } = parseArgs({
      args,
      options: {
        photo: { type: "string", multiple: true },
        calibration: { type: "string", multiple: true },
        all: { type: "boolean" },
        geometry: { type: "boolean" },
        compare: { type: "string", multiple: true },
        screen: { type: "boolean" },
        intent: { type: "string" },
        symbol: { type: "string", multiple: true },
        footprint: { type: "string", multiple: true },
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
    if (values.photo || values.calibration) {
      const { photo, calibration } = values;
      if (photo?.length !== 1 || !photo[0] || calibration?.length !== 1 || !calibration[0])
        throw Error("Provide exactly one --photo PHOTO.png and one --calibration SPEC.json");
      if (Object.keys(values).some((key) => key !== "photo" && key !== "calibration"))
        throw Error("Use --photo and --calibration without other inspect options");
      await output(JSON.stringify(readPhotoReference(photo[0], calibration[0])) + "\n");
      return 0;
    }
    if (values.help) {
      await output(usage);
      return 0;
    }
    const measuring =
      values.from !== undefined || values.to !== undefined || values["via-mm"] !== undefined;
    const selecting =
      values.net || values.ref || values.pad || measuring || values.request !== undefined;
    const experiment = values.screen || values.compare || values.intent !== undefined;
    if (values.geometry) {
      if (
        values.symbol ||
        values.footprint ||
        values.all ||
        measuring ||
        experiment ||
        values.request !== undefined
      )
        throw Error("--geometry accepts --board, --ref, --pad and --net");
      const file = values.board ?? "board.kicad_pcb";
      const geometry = boardGeometry(await readFile(file, "utf8"), {
        references: values.ref,
        nets: values.net,
        pads: values.pad,
      });
      await output(JSON.stringify(geometry) + "\n");
      return 0;
    }
    if (values.symbol || values.footprint) {
      if (values.board || selecting || experiment || values.all)
        throw Error("Use --symbol and --footprint separately from board inspection");
      const catalog = new KicadLibraryCatalog({
        symbols: process.env.KICAD_SYMBOL_DIR,
        footprints: process.env.KICAD_FOOTPRINT_DIR,
      });
      const parts = [],
        missing = [];
      for (const kind of ["symbol", "footprint"] as const) {
        for (const libId of new Set(values[kind])) {
          if (!catalog.has(kind)) throw Error("No configured " + kind + " library directory");
          const part = await catalog.describe(kind, libId);
          if (part) parts.push(part);
          else missing.push({ kind, libId });
        }
      }
      await output(JSON.stringify({ parts, missing }) + "\n");
      return 0;
    }
    const file = values.board ?? "board.kicad_pcb";
    if (experiment) {
      if (selecting)
        throw Error("Use --screen or --compare separately from selectors and --request");
      const targets = [];
      for (const candidate of values.compare ?? [])
        targets.push({ file: candidate, bytes: await readFile(candidate) });
      const intent =
        values.intent === undefined ? undefined : JSON.parse(await readFile(values.intent, "utf8"));
      const result = boardExperiment(await readFile(file), targets, intent, values.all);
      await output(JSON.stringify({ file, ...result }) + "\n");
      return 0;
    }
    if (measuring && (!values.from || !values.to))
      throw Error("Provide both --from REF.PAD and --to REF.PAD");
    const allowance = values["via-mm"];
    if (allowance !== undefined && !allowance.trim()) throw Error("Expected a number for --via-mm");
    if (
      values.request !== undefined &&
      (values.all || values.net || values.ref || values.pad || measuring)
    )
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
    const result = inspectBoardFile(await readFile(file), query);
    await output(JSON.stringify(result) + "\n");
    return 0;
  } catch (e) {
    process.stderr.write(
      JSON.stringify({ error: e instanceof Error ? e.message : String(e) }) + "\n",
    );
    return 2;
  }
}
