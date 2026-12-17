/** Preserve the raw export log separately. A reference can be mentioned many times. */
export function summarizeModelWarnings(warnings: readonly string[]) {
  let coverage: { rendered: number; total: number; assigned: number } | undefined;
  const sources: Array<{ kind: string; provider: string; url: string; refs: string[] }> = [];
  const messages: string[] = [];
  const missing = new Set<string>(),
    estimates = new Set<string>();
  for (const warning of warnings) {
    const bodies = /^Preview bodies \| (\d+) \| (\d+) \| (\d+)$/.exec(warning);
    if (bodies) {
      coverage = {
        rendered: Number(bodies[1]),
        total: Number(bodies[2]),
        assigned: Number(bodies[3]),
      };
      continue;
    }
    const source =
      /^Preview STEP \| (Manufacturer|Supplier|Family) \| ([\w -]+) \| (https:\/\/[^\s|]+) \| ([\w-]+(?:, [\w-]+)*)$/.exec(
        warning,
      );
    if (source) {
      sources.push({
        kind: source[1]!,
        provider: source[2]!,
        url: source[3]!,
        refs: source[4]!.split(", "),
      });
      continue;
    }
    messages.push(warning);
    const ref = /^Could not add 3D model for ([A-Za-z][A-Za-z0-9_/-]*)\.$/.exec(
      warning.trim(),
    )?.[1];
    if (ref) missing.add(ref);
    const assembly = /^Assembly model missing for (.+)\. Approximate preview only\.$/.exec(
      warning,
    )?.[1];
    if (assembly) estimates.add(assembly);
  }
  const absent = [...missing].filter((ref) => !estimates.has(ref));
  const sorted = [...estimates].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const counts = ["Manufacturer", "Supplier", "Family"].flatMap((kind) => {
    const total = sources
      .filter((source) => source.kind === kind)
      .reduce((sum, source) => sum + source.refs.length, 0);
    return total ? [total + " " + kind.toLowerCase()] : [];
  });
  const status = [
    sorted.length ? sorted.length + (sorted.length === 1 ? " estimate" : " estimates") : "",
    absent.length ? absent.length + " missing" : "",
    ...(coverage
      ? [
          coverage.rendered + "/" + coverage.total + (coverage.total === 1 ? " body" : " bodies"),
          ...counts.filter((c) => c.endsWith("family")),
        ]
      : counts),
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    coverage,
    sources,
    messages,
    absent,
    estimates: sorted,
    status: status || "Review model notes",
  };
}
