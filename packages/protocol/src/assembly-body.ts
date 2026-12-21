/** Identify exporter-created bodies separately from electrical footprints.
 * Only a matching board reference can own an auxiliary CAD node. */
export function assemblyBody(name: string, refs: ReadonlySet<string>, mate?: unknown) {
  if (refs.has(name)) return { label: name, owners: [name], accessory: false };
  const extra = /^(.+)_(MODULE|HEADER|TERMINAL)$/.exec(name);
  if (extra && refs.has(extra[1]!)) {
    const kind = extra[2] === "MODULE" ? "module" : extra[2] === "HEADER" ? "header" : "terminal";
    const owners = [extra[1]!];
    if (kind === "module" && typeof mate === "string" && refs.has(mate)) owners.push(mate);
    return { label: extra[1] + " " + kind, owners, accessory: true };
  }
  const estimate = /^Approximate (Teensy 4\.1|MAX98357A|Header and terminals|Speaker) \(([^()]+)\)$/.exec(name);
  if (estimate) {
    const owners = estimate[2]!.split("/");
    if (owners.every(ref => refs.has(ref))) return { label: name.slice(12), owners, accessory: true };
  }
  if (/^(?:Reference Speaker [\w-]+|Approximate Speaker)$/.test(name))
    return { label: name.replace(/^(?:Reference|Approximate) /, ""), owners: [], accessory: true };
  if (name.startsWith("Approximate ") && refs.has(name.slice(12)))
    return { label: name.slice(12), owners: [name.slice(12)], accessory: false };
  return null;
}
