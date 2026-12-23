import { footprintProperties, parseSexpr, kids } from "@fabdesk/board-workflow";
import { snapshotFromKicadPcb } from "@fabdesk/board-diff";
import { csvRows } from "../bom-csv";

export function reconcileAssembly(bom: string, pos: string, pcb: string) {
  const findings: { ref: string; field: string; expected?: string; actual?: string }[] = [];
  function rows(csv: string, source: string) {
    const [head, ...data] = csvRows(csv);
    const map = new Map<string, Record<string, string>>();
    if (!head?.some((k) => /^(ref|reference|designators?)$/i.test(k.trim())))
      throw new Error("Missing reference column in " + source);
    for (const row of data) {
      const r = Object.fromEntries(
        head.map((key, i) => [key.trim().toLowerCase(), row[i]?.trim() ?? ""]),
      );
      const refs = (r["designators"] ?? r["designator"] ?? r["ref"] ?? r["reference"] ?? "")
        .split(/[,;\s]+/)
        .filter(Boolean);
      if (!refs.length || (r["qty"] && Number(r["qty"]) !== refs.length))
        findings.push({ ref: refs.join(","), field: source + " quantity/references" });
      for (const ref of refs) {
        if (map.has(ref)) findings.push({ ref, field: "duplicate " + source });
        map.set(ref, r);
      }
    }
    return map;
  }
  const b = rows(bom, "BOM"),
    p = rows(pos, "CPL");
  const parts = new Map(snapshotFromKicadPcb(pcb).components.map((c) => [c.ref, c]));
  const props = new Map(
    kids(parseSexpr(pcb), "footprint").map((f) => {
      const fields = footprintProperties(f);
      return [
        fields["Reference"],
        Object.fromEntries(Object.entries(fields).map(([k, v]) => [k.toLowerCase(), v])),
      ];
    }),
  );
  for (const ref of new Set([...b.keys(), ...p.keys()])) {
    const line = b.get(ref),
      place = p.get(ref),
      c = parts.get(ref);
    if (!line || !place || !c) {
      findings.push({ ref, field: !line ? "missing BOM" : !place ? "missing CPL" : "missing PCB" });
      continue;
    }
    const check = (field: string, expected: string, actual: string) => {
      if (expected !== actual) findings.push({ ref, field, expected, actual });
    };
    check("value", line["value"] ?? "", place["val"] ?? place["value"] ?? "");
    for (const k of ["MPN", "LCSC"]) {
      const expected = line[k.toLowerCase()] ?? "",
        actual = place[k.toLowerCase()] || props.get(ref)?.[k.toLowerCase()] || "";
      if (expected || actual) check(k, expected, actual);
    }
    check("side", c.layer === "B.Cu" ? "bottom" : "top", place["side"]?.toLowerCase() ?? "");
    const rot = place["rot"] ?? place["rotation"];
    if (
      !rot ||
      !Number.isFinite(Number(rot)) ||
      Math.abs(((((Number(rot) - (c.rotation ?? 0)) % 360) + 540) % 360) - 180) > 0.001
    )
      findings.push({
        ref,
        field: "rotation",
        expected: String(c.rotation ?? 0),
        actual: rot ?? "",
      });
  }
  return {
    bomRefs: b.size,
    cplRefs: p.size,
    findings,
    scope:
      "Native KiCad position convention. Supplier IDs compared against footprint fields when absent from CPL.",
  };
}
