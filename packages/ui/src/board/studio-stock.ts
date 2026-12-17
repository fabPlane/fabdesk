import type { StudioComponent, StudioStock } from "@fabdesk/protocol";

export function supplyLines(parts: StudioComponent[], quantity: number, stock?: StudioStock) {
  const groups = new Map<string, StudioComponent[]>();
  for (const p of parts) {
    const id = p.lcsc || p.mpn || p.key;
    const group = groups.get(id) ?? [];
    group.push(p);
    groups.set(id, group);
  }
  return [...groups.values()].map((group) => {
    const first = group[0]!,
      keyword = first.lcsc || first.mpn,
      needed = group.length * quantity;
    const item = stock?.items.find((i) => i.keyword === keyword);
    const offer = first.lcsc ? item?.offers.find((o) => o.code === first.lcsc) : undefined;
    const price = offer?.prices.find((p) => needed >= p.from && (p.to < 0 || needed <= p.to))?.usd;
    const mismatch =
      offer && group.some((p) => p.mpn && p.mpn.toUpperCase() !== offer.mpn.toUpperCase());
    const packages = new Set(group.map((p) => p.footprint));
    const recommended = Math.max(offer?.minimum ?? 0, needed + (offer?.loss ?? 0));
    const status = group.some((p) => p.issues.length)
      ? "Review fields"
      : packages.size > 1
        ? "Mixed footprints"
        : !keyword
          ? "Unassigned"
          : !item
            ? "Unchecked"
            : item.error
              ? item.error
              : !first.lcsc
                ? "Choose code"
                : !offer
                  ? "No exact match"
                  : mismatch
                    ? "MPN mismatch"
                    : offer.stock === null
                      ? "Unknown stock"
                      : offer.stock < needed
                        ? "Short by " + (needed - offer.stock)
                        : offer.stock < recommended
                          ? "Review allowance"
                          : "In stock";
    return {
      group,
      keyword,
      needed,
      item,
      offer,
      status,
      total: status === "In stock" && price != null ? price * needed : null,
    };
  });
}
