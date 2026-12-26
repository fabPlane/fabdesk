import { childBlocks, unquote } from "./sexpr";
import type { ComponentSnapshot } from "./types";

export const procurementReasons = {
  manufacturer: "manufacturer",
  mpn: "mpn",
  sku: "sku",
  dnp: "dnp",
  excludeFromBom: "exclude-from-bom",
} as const;

type Procurement = Pick<ComponentSnapshot, keyof typeof procurementReasons>;

const keys = Object.keys(procurementReasons) as (keyof Procurement)[];

export function procurementChanges(before: ComponentSnapshot, after: ComponentSnapshot) {
  const old = before.procurementBySource;
  const next = after.procurementBySource;
  // Compare like sources only. Keep the flat comparison for legacy and single-source snapshots.
  return keys.filter(key =>
    before[key] !== after[key] ||
    (old?.pcb && next?.pcb && old.pcb[key] !== next.pcb[key]) ||
    (old?.schematic && next?.schematic && old.schematic[key] !== next.schematic[key])
  ).map(key => procurementReasons[key]);
}

function flag(value: string | undefined): boolean | undefined {
  if (!value) return undefined;
  if (/^(yes|true|1)$/i.test(value)) return true;
  if (/^(no|false|0)$/i.test(value)) return false;
  return undefined;
}

/** Only direct fields belong to this instance. Native flags take priority over custom fields. */
export function procurementFields(body: string, source: "pcb" | "schematic") {
  const fields = new Map<string, string>();
  const result: Procurement = {};
  for (const block of childBlocks(body)) {
    if (block.name === "property") {
      const match = /^\(property\s+"((?:[^"\\]|\\.)*)"\s+"((?:[^"\\]|\\.)*)"/.exec(block.body);
      if (!match) continue;
      const key = unquote(match[1]!).toLowerCase().replace(/[\s_-]+/g, "");
      const value = unquote(match[2]!).trim();
      if (value) fields.set(key, value);
    } else if (block.name === "attr") {
      const attrs = block.body.slice(1, -1).split(/\s+/);
      if (attrs.includes("dnp")) result.dnp = true;
      if (attrs.includes("exclude_from_bom")) result.excludeFromBom = true;
    } else if (block.name === "dnp" || block.name === "in_bom" || block.name === "exclude_from_bom") {
      const value = flag(block.body.slice(block.name.length + 1, -1).trim());
      if (value === undefined) continue;
      if (block.name === "dnp") result.dnp = value;
      else result.excludeFromBom = block.name === "in_bom" ? !value : value;
    }
  }
  // Prefer canonical field names regardless of file order. Never infer IDs from Value or Supplier.
  function get(...aliases: string[]) {
    for (const alias of aliases) {
      const value = fields.get(alias);
      if (value !== undefined) return value;
    }
    return undefined;
  }
  const manufacturer = get("manufacturer", "mfr", "mfg", "manufacturername");
  const mpn = get(
    "mpn", "manufacturerpartnumber", "manufacturerpartno", "manufacturerpart#", "manufacturerpart",
    "mfrpartnumber", "mfrpartno", "mfrpart#", "mfrpart", "mfrpn", "mfgpartnumber", "mfgpn",
  );
  const sku = get(
    "sku", "suppliersku", "vendorsku", "supplierpartnumber", "supplierpart#", "vendorpartnumber", "vendorpart#",
    "lcsc", "lcsc#", "lcscpart", "lcscpart#", "lcscpartnumber", "lcscpartno",
    "digikeypartnumber", "digikeypart#", "digikeysku", "mouserpartnumber", "mouserpart#", "mousersku",
  );
  if (manufacturer) result.manufacturer = manufacturer;
  if (mpn) result.mpn = mpn;
  if (sku) result.sku = sku;
  const dnp = flag(get("dnp", "donotpopulate", "donotplace"));
  const excluded = flag(get("excludefrombom"));
  if (dnp !== undefined) result.dnp ??= dnp;
  if (excluded !== undefined) result.excludeFromBom ??= excluded;
  return { ...result, procurementBySource: { [source]: result } };
}
