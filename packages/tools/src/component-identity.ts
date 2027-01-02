import { realpath } from "node:fs/promises";
import { createHash } from "node:crypto";
import { z } from "zod/v4";
import { readSavedBoardModels, rootSymbolFields, requiresComponentBody } from "@fabdesk/kicad";
import {
  NetlistFile,
  type StudioReport,
  type StudioComponent,
  type NetlistComponent,
} from "@fabdesk/protocol";
import { inspectOwnedProjectFile } from "./assembly";
import { csvRows } from "./bom-csv";
import { ToolError } from "./registry";

export const componentFile = "board.components.json";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const mm = z.number().finite().min(-500).max(500);
export const choice = z.object({
  ref: z.string().min(1).max(128),
  key: z.string().length(64),
  mpn: z
    .string()
    .trim()
    .max(120)
    .regex(/^[^\x00-\x1f]*$/),
  lcsc: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^(?:C[1-9]\d{1,13})?$/),
  adjustment: z
    .object({
      x: mm,
      y: mm,
      z: mm,
      turn: z.number().min(-360).max(360),
      flip: z.boolean(),
      candidate: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    })
    .nullable(),
});
export const settings = z
  .object({ version: z.literal(1), choices: z.array(choice).max(10000) })
  .refine(
    (data) => new Set(data.choices.map((c) => c.ref)).size === data.choices.length,
    "Duplicate component assignment",
  );
type Fields = Record<string, string>;
function field(fields: Fields, re: RegExp) {
  return (
    Object.entries(fields)
      .find(([k, v]) => re.test(k.trim()) && v.trim() && v !== "~")?.[1]
      .trim() ?? ""
  );
}
const mpnKey = /^(mpn|manufacturer[ _]part[ _]number|manufacturer part|mfr part|part number)$/i;
const skuKey = /^(lcsc|lcsc#|lcsc part(?: #| number)?|jlcpcb part #?|jlc code)$/i;
const validCode = /^C[1-9]\d{1,13}$/i;
function csvSuggestions(
  csv: string,
  file: string,
  add: (ref: string, s: NonNullable<StudioComponent["suggestion"]>) => void,
) {
  const [header, ...rows] = csvRows(csv);
  if (!header) return;
  for (const row of rows) {
    const fields = Object.fromEntries(header.map((key, i) => [key, row[i] ?? ""]));
    const scope = field(fields, /^scope$/i);
    if ((scope && !/^pcb$/i.test(scope)) || /^(1|yes|true|x|dnp)$/i.test(field(fields, /^dnp$/i)))
      continue;
    const lcsc = field(fields, skuKey).toUpperCase(),
      mpn = field(fields, mpnKey) || field(fields, /^MPN or search term$/i);
    if (!validCode.test(lcsc)) continue;
    for (const ref of field(fields, /^(designator|reference|refs?|parts|references)$/i).split(
      /[,\s;]+/,
    ))
      if (ref) add(ref, { mpn, lcsc, file });
  }
}

function identityKey(fp: ReturnType<typeof readSavedBoardModels>[number]) {
  return hash(
    JSON.stringify([
      fp.ref,
      fp.uuid,
      fp.footprint,
      fp.value ?? "",
      fp.side,
      fp.alignmentPads,
      fp.mpn,
      fp.lcsc,
      fp.models,
      fp.placement?.rotationDeg,
    ]),
  );
}

export async function componentInventory(dir: string, text: string) {
  const root = await realpath(dir);
  const inputs = await Promise.all(
    [componentFile, "parts.csv", "ordering.csv", "board.kicad_sch", "circuit.netlist.json"].map(
      async (file) => {
        try {
          return (await inspectOwnedProjectFile(root, file, 20 * 1024 * 1024, true)).text ?? "";
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
          throw e;
        }
      },
    ),
  );
  const [saved, parts, orders, sch, net] = inputs;
  const data = settings.parse(saved ? JSON.parse(saved) : { version: 1, choices: [] });
  const choices = new Map(data.choices.map((c) => [c.ref, c]));
  const report: StudioReport = {
    revision: hash(JSON.stringify([hash(text), ...inputs.map(hash)])),
    parts: [],
    notices: [],
    excluded: 0,
  };
  const symbols = new Map<string, Fields[]>(),
    suggestions = new Map<string, NonNullable<StudioComponent["suggestion"]>[]>();
  function addSymbol(fields: Fields) {
    const ref = fields["Reference"];
    if (ref) symbols.set(ref, [...(symbols.get(ref) ?? []), fields]);
  }
  try {
    if (sch) for (const f of rootSymbolFields(sch)) addSymbol(f);
    else if (net)
      for (const c of NetlistFile.parse(JSON.parse(net)).netlist.components)
        addSymbol({ ...c.fields, Reference: c.ref, Value: c.value, Footprint: c.footprint ?? "" });
  } catch {
    report.notices.push("Could not read symbol fields. Check the schematic or netlist.");
  }
  for (const [csv, file] of [
    [parts, "parts.csv"],
    [orders, "ordering.csv"],
  ] as const)
    if (csv)
      try {
        csvSuggestions(csv, file, (ref, s) =>
          suggestions.set(ref, [...(suggestions.get(ref) ?? []), s]),
        );
      } catch {
        report.notices.push("Invalid CSV in " + file);
      }
  const seen = new Set<string>(),
    duplicates = new Set<string>();
  for (const fp of readSavedBoardModels(text, true)) {
    if (fp.excludeBom || fp.dnp || !requiresComponentBody(fp)) {
      report.excluded++;
      continue;
    }
    const { ref, footprint, side } = fp,
      value = fp.value ?? "";
    if (!ref || ref.includes("?")) {
      report.notices.push("Unannotated footprint " + footprint);
      continue;
    }
    if (seen.has(ref)) {
      duplicates.add(ref);
      continue;
    }
    seen.add(ref);
    const key = identityKey(fp);
    const issues: string[] = [],
      sources = ["PCB"],
      fields = [fp.properties ?? {}];
    for (const symbol of symbols.get(ref) ?? []) {
      if (
        (symbol["Footprint"] && symbol["Footprint"] !== footprint) ||
        (symbol["Value"] && symbol["Value"] !== value)
      ) {
        issues.push("Value or footprint differs from symbol");
        continue;
      }
      fields.push(symbol);
    }
    if (fields.length > 1) sources.push(sch ? "Schematic" : "Netlist");
    function unique(re: RegExp, label: string) {
      const values = [...new Set(fields.map((f) => field(f, re)).filter(Boolean))];
      if (values.length > 1) {
        issues.push("Conflicting " + label);
        return "";
      }
      return values[0] ?? "";
    }
    let mpn = unique(mpnKey, "MPN"),
      lcsc = unique(skuKey, "LCSC code").toUpperCase();
    if (lcsc && !validCode.test(lcsc)) {
      issues.push("Invalid LCSC code");
      lcsc = "";
    }
    const edit = choices.get(ref),
      active = edit?.key === key ? edit : null;
    if (edit && !active) issues.push("Discarded stale assignment");
    if (active) {
      if ((mpn && active.mpn !== mpn) || (lcsc && active.lcsc !== lcsc))
        issues.push("Assignment differs from native fields");
      mpn = active.mpn;
      lcsc = active.lcsc;
      sources.push("Assignment");
    }
    const rows = suggestions.get(ref) ?? [],
      row = rows[0];
    if (rows.some((s) => s.lcsc !== row?.lcsc || s.mpn !== row?.mpn))
      issues.push("Ambiguous CSV entries");
    const suggestion = row && !issues.length && !active && (!lcsc || !mpn) ? row : null;
    if (row && ((lcsc && lcsc !== row.lcsc) || (mpn && row.mpn && mpn !== row.mpn)))
      issues.push("CSV differs from assignment");
    report.parts.push({
      ref,
      footprint,
      value,
      side,
      key,
      pins: fp.alignmentPads?.length ?? 0,
      nets: fp.nets ?? [],
      manufacturer:
        field(fields[0]!, /^(manufacturer|mfr)$/i) ||
        field(fields[1] ?? {}, /^(manufacturer|mfr)$/i),
      datasheet: field(fields[0]!, /^datasheet$/i) || field(fields[1] ?? {}, /^datasheet$/i),
      sources,
      mpn,
      lcsc,
      issues,
      saved: !!active,
      adjustment: active?.adjustment ?? null,
      suggestion: issues.length ? null : suggestion,
    });
  }
  for (const ref of duplicates) report.notices.push("Duplicate reference " + ref);
  report.parts = report.parts
    .filter((p) => !duplicates.has(p.ref))
    .sort((a, b) => a.ref.localeCompare(b.ref, "en", { numeric: true }));
  return { report, choices };
}

/** Only supplement missing identifiers. A BOM conflict must be resolved in the source. */
export function enrichBom(components: NetlistComponent[], pcb: string, saved: string) {
  const ids = new Map(settings.parse(JSON.parse(saved)).choices.map((c) => [c.ref, c]));
  const seen = new Set<string>();
  const rows = new Map(components.map((c) => [c.ref, c]));
  for (const fp of readSavedBoardModels(pcb, true)) {
    if (!fp.ref) continue;
    const row = rows.get(fp.ref),
      edit = ids.get(fp.ref);
    if (!row || !edit || (!edit.mpn && !edit.lcsc)) continue;
    if (
      seen.has(fp.ref) ||
      fp.dnp ||
      fp.excludeBom ||
      row.value !== fp.value ||
      row.footprint !== fp.footprint ||
      edit.key !== identityKey(fp)
    )
      throw new ToolError("Review stale component assignment for " + fp.ref, "precondition");
    seen.add(fp.ref);
    for (const fields of [fp.properties ?? {}, row.fields ?? {}]) {
      const code = field(fields, skuKey),
        mpn = field(fields, mpnKey);
      if ((code && code.toUpperCase() !== edit.lcsc) || (mpn && mpn !== edit.mpn))
        throw new ToolError("Resolve conflicting component fields for " + fp.ref, "precondition");
    }
    row.fields = {
      ...row.fields,
      ...(edit.mpn ? { MPN: edit.mpn } : {}),
      ...(edit.lcsc ? { LCSC: edit.lcsc } : {}),
    };
  }
}
