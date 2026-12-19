// Reel suffixes are search hints. Require the same vendor, outline
// and number of pins before asking for an alternate drawing.
function packageKey(raw: unknown) {
  const m = /^([A-Z]+-\d+)[_(](\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)(?:mm)?\)?$/i.exec(String(raw));
  return m ? [m[1]!.toUpperCase(), ...[Number(m[2]), Number(m[3])].sort()].join(":") : undefined;
}
export function reelOptions(rows: unknown, code: string, mpn: string, base: string) {
  if (!Array.isArray(rows)) return [];
  const current = rows.filter((r) => r?.componentCode === code && r.componentModelEn === mpn);
  if (current.length !== 1 || !current[0].componentBrandEn) return [];
  const family = packageKey(current[0].componentSpecificationEn);
  if (!family) return [];
  return rows
    .filter(
      (r) =>
        r?.componentCode !== code &&
        /^C[1-9]\d{2,10}$/.test(r?.componentCode) &&
        r.componentBrandEn === current[0].componentBrandEn &&
        packageKey(r.componentSpecificationEn) === family &&
        typeof r.componentModelEn === "string" &&
        r.componentModelEn.replace(/-(?:RL?|TR)\d*$/i, "") === base,
    )
    .slice(0, 2);
}
export function sameDrawingSize(shapes: string[], spec: string) {
  const titles = shapes
    .filter((s) => s.startsWith("SVGNODE~"))
    .map((s) => JSON.parse(s.slice(8)).attrs)
    .filter((a) => a?.c_etype === "outline3D");
  const dims = /_L([\d.]+)-W([\d.]+)(?:-|$)/.exec(titles[0]?.title);
  return (
    titles.length === 1 &&
    !!dims &&
    packageKey(spec)?.split(":").slice(1).join(":") ===
      [Number(dims[1]), Number(dims[2])].sort().join(":")
  );
}
