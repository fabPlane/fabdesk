/** Preserve the raw export log separately. A reference can be mentioned many times. */
export function summarizeModelWarnings(warnings: readonly string[]) {
  const missing = new Set<string>(),
    estimates = new Set<string>();
  for (const warning of warnings) {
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
  const status = [
    sorted.length ? sorted.length + (sorted.length === 1 ? " estimate" : " estimates") : "",
    absent.length ? absent.length + " missing" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return { absent, estimates: sorted, status: status || "Review model notes" };
}
