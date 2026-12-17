import {
  readSavedBoardModels,
  requiresComponentBody,
  measureGlb,
  type PartVariants,
} from "@fabdesk/kicad";

// Only identify supplied parts after verifying per-reference meshes in the
// actual unfused preview. Native mechanical checks still use the saved PCB.
export function partModelNotes(
  parts: PartVariants | undefined,
  roots: ReturnType<typeof measureGlb>["roots"],
  board: string,
) {
  const loaded = new Set<string>(),
    warnings: string[] = [];
  if (!parts?.size) return { loaded, warnings };
  const meshes = new Set(
    roots.filter((node) => node.bounds && node.vertices).map((node) => node.name),
  );
  const groups = new Map<string, string[]>();
  for (const part of parts.values()) {
    if (!meshes.has(part.ref)) {
      warnings.push("Could not add 3D model for " + part.ref + ".");
      continue;
    }
    loaded.add(part.ref);
    const key = [part.kind, part.provider, part.url].join(" | ");
    const refs = groups.get(key) ?? [];
    refs.push(part.ref);
    groups.set(key, refs);
  }
  for (const [source, refs] of groups) {
    warnings.push(
      "Preview STEP | " +
        source +
        " | " +
        refs.sort((a, b) => a.localeCompare(b, "en", { numeric: true })).join(", "),
    );
  }
  if (loaded.size) {
    const fitted = readSavedBoardModels(board).filter(requiresComponentBody);
    const references = new Set(fitted.map((fp) => fp.ref));
    if (!references.has(null) && references.size === fitted.length) {
      const rendered = fitted.filter((fp) => meshes.has(fp.ref!)).length;
      warnings.push(`Preview bodies | ${rendered} | ${fitted.length} | ${rendered - fitted.filter(fp=>loaded.has(fp.ref!)).length}`);
    }
  }
  return { loaded, warnings: warnings.sort() };
}
