/** Preserve the raw export log separately. A reference can be mentioned many times. */
export function summarizeModelWarnings(warnings: readonly string[]) {
  let coverage: { rendered: number; total: number; assigned: number } | undefined;
  const candidates = new Map<string, string>(),
    manual = new Map<string, string>(),
    review = new Set<string>();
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
      /^Preview (?:STEP|drawing) \| (Manufacturer|Supplier|Community|Candidate|Family|Illustration) \| ([\w -]+) \| (https:\/\/[^\s|]+) \| ([\w-]+(?:, [\w-]+)*)$/.exec(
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
    const pending =
      /^([\w,-]+(?:, [\w-]+)*): (cached EasyEDA STEP|manual STEP preview).*Placement needs review\. .*?(?: #([a-f0-9]{64}))?$/.exec(
        warning,
      );
    if (pending)
      for (const ref of pending[1]!.split(", ")) {
        review.add(ref);
        if (pending[3])
          (pending[2] === "manual STEP preview" ? manual : candidates).set(ref, pending[3]);
      }
    messages.push(warning);
    const ref = /^Could not add 3D model for ([A-Za-z][A-Za-z0-9_/-]*)\.$/.exec(
      warning.trim(),
    )?.[1];
    if (ref) missing.add(ref);
    const unassigned = /^([\w/-]+): no 3D model is assigned/.exec(warning)?.[1];
    if (unassigned) missing.add(unassigned);
    const assembly = /^Assembly model missing for (.+)\. Approximate preview only\.$/.exec(
      warning,
    )?.[1];
    if (assembly) estimates.add(/^Speaker \(([\w-]+)\)$/.exec(assembly)?.[1] ?? assembly);
  }
  const displayed = new Set(sources.flatMap(source=>source.refs));
  const absent = [...missing].filter((ref) => !estimates.has(ref) && !displayed.has(ref));
  const sorted = [...estimates].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const counts = ["Manufacturer", "Supplier", "Community", "Candidate", "Family", "Illustration"].flatMap(
    (kind) => {
      const total = sources
        .filter((source) => source.kind === kind)
        .reduce((sum, source) => sum + source.refs.length, 0);
      return total ? [total + " " + kind.toLowerCase()] : [];
    },
  );
  const status = [
    review.size ? review.size + " to align" : "",
    sorted.length ? sorted.length + (sorted.length === 1 ? " estimate" : " estimates") : "",
    absent.length ? absent.length + " missing" : "",
    ...(coverage
      ? [
          coverage.rendered + "/" + coverage.total + (coverage.total === 1 ? " body" : " bodies"),
          ...counts.filter(
            (c) => c.endsWith("family") || c.endsWith("community") || c.includes("candidate") || c.includes("illustration"),
          ),
        ]
      : counts),
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    candidates,
    manual,
    review,
    coverage,
    sources,
    messages,
    absent,
    estimates: sorted,
    status: status || "Review model notes",
  };
}

/** A component-pair check needs at least two independently linked bodies. */
export function fitSummary(fit: import("./assembly-fit").FitReport) {
  if (fit.refs.length < 2) return "Collision check needs at least two linked bodies.";
  if (fit.pairs.length)
    return (
      fit.pairs.length + (fit.pairs.length === 1 ? " possible collision" : " possible collisions")
    );
  return fit.limited
    ? "Collision scan incomplete."
    : "No overlaps above 0.02 mm among linked bodies";
}
