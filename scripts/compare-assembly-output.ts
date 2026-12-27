import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { parseCsv } from "../packages/board-workflow/src/release/csv";

const help = `bun scripts/compare-assembly-output.ts --before-bom FILE --before-cpl FILE --after-bom FILE --after-cpl FILE
  [--before-manifest FILE] [--after-manifest FILE] [--before-pcb FILE] [--after-pcb FILE]
  [--shared-convention jlc]
Compare final CSVs locally as JSON. Use jlc only to assert shared mm origin, axes,
side and rotation conventions. Otherwise placement differences are raw observations.
BOM fields include Comment or Value (reported as value), Footprint, Manufacturer,
MPN, vendor code and DNP. Conflicting aliases are errors. Only fields known on
both sides contribute to changed.fields. Check before.unknown and after.unknown
for refs with blank or absent fields. Text comparisons trim surrounding spaces.
Rotations compare exactly modulo 360 (max 1024 trimmed characters and 324
decimal places after applying exponents and removing trailing zeros). Numeric
JSON values may round, even for distinct rotations.
Manifest file keys are relative to each manifest. PCB files are only hashed.
Exit 0 for comparison (including changes or unknowns), 1 for evidence conflicts,
2 for invalid inputs. No manufacturing approval.`;

const options = {
  "before-bom": { type: "string" }, "before-cpl": { type: "string" },
  "after-bom": { type: "string" }, "after-cpl": { type: "string" },
  "before-manifest": { type: "string" }, "after-manifest": { type: "string" },
  "before-pcb": { type: "string" }, "after-pcb": { type: "string" },
  "shared-convention": { type: "string" }, help: { type: "boolean", short: "h" },
} as const;

type Row = Record<string, string>;
function optional(row: Row, ...names: string[]) {
  const values = new Set(names.map(name => row[name]?.trim()).filter(Boolean));
  if (values.size > 1) throw new Error(`Conflicting ${names.join("/")} fields`);
  return [...values][0] ?? null;
}

function part(row: Row) {
  const flag = optional(row, "DNP")?.toLowerCase();
  let dnp: boolean | null = null;
  if (flag) {
    if (["yes", "true", "1", "dnp"].includes(flag)) dnp = true;
    else if (["no", "false", "0"].includes(flag)) dnp = false;
    else throw new Error("Invalid DNP");
  }
  return {
    value: optional(row, "Comment", "Value"),
    footprint: optional(row, "Footprint"),
    manufacturer: optional(row, "Manufacturer"),
    mpn: optional(row, "MPN", "Manufacturer Part Number", "Manufacturer Part #"),
    vendor: optional(row, "LCSC Part #", "JLCPCB Part #", "LCSC"),
    dnp,
  };
}

function decimal(row: Row, key: string) {
  const value = row[key]!.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(Number(value)))
    throw new Error(`Invalid ${key}`);
  return value;
}

// Fixed-point degrees keep equality exact through the smallest binary64 decimal exponent.
const rotationPlaces = 324;
const turn = 360n * 10n ** BigInt(rotationPlaces);

function normalizeRotation(value: string) {
  if (value.length > 1024) throw new Error("Invalid Rotation");
  const [mantissa, exponent = "0"] = value.split(/e/i);
  const [whole, fraction = ""] = mantissa!.split(".");
  const digits = whole!.replace(/^[+-]/, "") + fraction;
  const significant = digits.replace(/0+$/, "");
  if (!significant) return 0n;

  const shift = rotationPlaces + Number(exponent) - fraction.length + (digits.length - significant.length);
  // Bound the power before allocating it, including for exponents that underflow Number.
  if (shift < 0 || shift > rotationPlaces + 308) throw new Error("Invalid Rotation");
  const remainder = (BigInt(significant) * 10n ** BigInt(shift)) % turn;
  return value.startsWith("-") && remainder !== 0n ? turn - remainder : remainder;
}

function placement(row: Row) {
  const side = row.Layer!.trim().toLowerCase();
  if (side !== "top" && side !== "bottom") throw new Error("Invalid Layer");
  const rotation = normalizeRotation(decimal(row, "Rotation"));
  return { side, x: Number(decimal(row, "Mid X")), y: Number(decimal(row, "Mid Y")), rotation };
}

function indexRows<T>(bytes: Buffer, kind: "bom" | "cpl", convert: (row: Row) => T) {
  const headers = kind === "bom" ? ["Designator"] : ["Designator", "Mid X", "Mid Y", "Layer", "Rotation"];
  const rows = parseCsv(new TextDecoder("utf-8", { fatal: true }).decode(bytes), headers);
  if (!rows.length) throw new Error("Missing data rows");
  const result = new Map<string, T>();
  rows.forEach((row, i) => {
    try {
      const data = convert(row);
      for (const item of kind === "bom" ? row.Designator!.split(",") : [row.Designator!]) {
        const ref = item.trim();
        if (!ref || /[\s,\x00-\x1f]/.test(ref)) throw new Error("Invalid Designator");
        if (result.has(ref)) throw new Error(`Duplicate Designator ${ref}`);
        result.set(ref, data);
      }
    } catch (error) {
      throw new Error(`record ${i + 2}: ${error}`);
    }
  });
  return result;
}

function file(path: string) {
  const bytes = readFileSync(path);
  return { path, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function hash(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string" || !/^[a-f\d]{64}$/i.test(value)) throw new Error("Invalid manifest SHA-256");
  return value.toLowerCase();
}

function check(actual: string | null, expected: string | null) {
  return { actual, expected, status: !actual || !expected ? "unknown" : actual === expected ? "match" : "mismatch" };
}

function load(label: "before" | "after", args: Partial<Record<keyof typeof options, string | boolean>>) {
  function path(key: "bom" | "cpl" | "manifest" | "pcb") {
    const value = args[`${label}-${key}`];
    return typeof value === "string" ? value : "";
  }
  function required(key: "bom" | "cpl") {
    if (!path(key)) throw new Error(`Missing --${label}-${key}`);
    return file(path(key));
  }
  const b = required("bom"), c = required("cpl");
  const manifest = path("manifest");
  const data = manifest ? JSON.parse(readFileSync(manifest, "utf8")) : {};
  for (const obj of [data, data?.files, data?.sources])
    if (obj !== undefined && (!obj || typeof obj !== "object" || Array.isArray(obj))) throw new Error("Invalid manifest");
  function artifact(input: ReturnType<typeof file>) {
    if (!manifest) return check(input.sha256, null);
    const key = relative(dirname(resolve(manifest)), resolve(input.path)).split(sep).join("/");
    const expected = !key.startsWith("../") && Object.hasOwn(data.files ?? {}, key)
      ? hash(data.files[key]) : null;
    return check(input.sha256, expected);
  }
  const provenance = {
    manifestSupplied: !!manifest,
    pcb: check(path("pcb") ? file(path("pcb")).sha256 : null, hash(data.sources?.pcb)),
    bom: artifact(b), cpl: artifact(c),
  };
  function parse<T>(kind: "bom" | "cpl", convert: (row: Row) => T) {
    try { return indexRows(kind === "bom" ? b.bytes : c.bytes, kind, convert); }
    catch (error) { throw new Error(`${label} ${kind}: ${error}`); }
  }
  const bom = parse("bom", part), cpl = parse("cpl", placement);
  const bomRefs = [...bom.keys()].sort(), cplRefs = [...cpl.keys()].sort();
  const dnp = bomRefs.filter(ref => bom.get(ref)!.dnp);
  const missingCpl = bomRefs.filter(ref => !cpl.has(ref) && !bom.get(ref)!.dnp);
  const missingBom = cplRefs.filter(ref => !bom.has(ref));
  const placedDnp = dnp.filter(ref => cpl.has(ref));
  const centers = new Map<string, string[]>();
  for (const ref of cplRefs) {
    const { side, x, y } = cpl.get(ref)!;
    const key = JSON.stringify([side, x, y]);
    if (!centers.has(key)) centers.set(key, []);
    centers.get(key)!.push(ref);
  }
  const coincidentCenterWarnings = [...centers.values()].filter(group => group.length > 1);
  const unknown = (key: keyof ReturnType<typeof part>) => bomRefs.filter(ref => bom.get(ref)![key] === null);
  const report = {
    bomCount: bom.size, cplCount: cpl.size, missingCpl, missingBom, dnp, placedDnp,
    unknown: {
      value: unknown("value"), footprint: unknown("footprint"), manufacturer: unknown("manufacturer"),
      mpn: unknown("mpn"), vendor: unknown("vendor"), dnp: unknown("dnp"),
    },
    coincidentCenterWarnings, provenance,
  };
  const conflict = !!(missingCpl.length || missingBom.length || placedDnp.length) ||
    [provenance.bom, provenance.cpl, provenance.pcb].some(item => item.status === "mismatch");
  return { bom, cpl, report, conflict };
}

function compare<T extends Record<string, unknown>>(before: Map<string, T>, after: Map<string, T>) {
  const added = [...after.keys()].filter(ref => !before.has(ref)).sort();
  const removed = [...before.keys()].filter(ref => !after.has(ref)).sort();
  const changed = [];
  for (const ref of [...before.keys()].sort()) {
    const a = before.get(ref)!, b = after.get(ref);
    if (!b) continue;
    const fields = Object.keys(a).filter(key => a[key] !== null && b[key] !== null && a[key] !== b[key]);
    if (fields.length) changed.push({ ref, fields, before: a, after: b });
  }
  return { added, removed, changed };
}

function main() {
  const { values, tokens } = parseArgs({ options, tokens: true });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) throw new Error(`Duplicate --${token.name}`);
    if (token.value === "") throw new Error(`Empty --${token.name}`);
    seen.add(token.name);
  }
  if (values.help) return console.log(help);
  const convention = values["shared-convention"];
  if (convention !== undefined && convention !== "jlc") throw new Error("Expected --shared-convention jlc");
  const before = load("before", values), after = load("after", values);
  const a = before.report.provenance.pcb, b = after.report.provenance.pcb;
  console.log(JSON.stringify({
    convention: convention ?? "unknown",
    placementInterpretation: convention ? "shared convention asserted by caller" : "raw differences only",
    limitations: [
      "Rotation modulo 360. No physical equivalence or manufacturing approval.",
      "Only supplied BOM, CPL and PCB bytes are checked against corresponding manifest entries.",
      "Manifest claims are unauthenticated and cannot prove derivation.",
    ],
    sourceIdentity: check(a.actual, b.actual).status,
    manifestSourceClaims: check(a.expected, b.expected).status,
    before: before.report, after: after.report,
    bom: compare(before.bom, after.bom), cpl: compare(before.cpl, after.cpl),
  }, (key, value) => key === "rotation" ? Number(`${value}e-${rotationPlaces}`) : value, 2));
  if (before.conflict || after.conflict) process.exitCode = 1;
}

try { main(); }
catch (error) {
  console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 2;
}
