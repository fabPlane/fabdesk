import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readProjectSettings, netsByClass } from "../project";

/** Resolve simple native project rules; conditional/composite rules stay with KiCad's DRC. */
export function moveClearance(
  projectDir: string,
  stem: string,
): { clearance: ((a: string, b: string) => number) & { notice?: string }; custom: boolean } {
  const file = join(projectDir, `${stem}.kicad_pro`);
  const raw = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  const ps = raw ? readProjectSettings(JSON.stringify(raw)) : null;
  const dru = join(projectDir, `${stem}.kicad_dru`);
  const custom =
    existsSync(dru) &&
    /\(constraint\s+(?:clearance|physical_clearance)\b/.test(
      readFileSync(dru, "utf8").replace(/#[^\n]*/g, ""),
    );
  const compositePossible =
    Object.values(raw?.net_settings?.netclass_assignments ?? {}).some(
      (v) => Array.isArray(v) && v.length > 1,
    ) ||
    (ps?.patterns.length ?? 0) > 1 ||
    (Object.keys(ps?.assignments ?? {}).length > 0 && (ps?.patterns.length ?? 0) > 0);
  const cache = new Map<string, number | null>();
  const netClearance = (net: string): number | null => {
    if (!ps) return 0.2;
    if (cache.has(net)) return cache.get(net)!;
    const assigned = raw?.net_settings?.netclass_assignments?.[net];
    const names = new Set<string>(assigned ? [assigned].flat().map(String) : []);
    for (const pattern of ps.patterns) {
      const match = netsByClass({ ...ps, patterns: [pattern], assignments: {} }, [net]).get(net);
      if (match) names.add(match);
    }
    // Composite class property precedence is native KiCad behavior, not a maximum of guessed limits.
    const value =
      names.size > 1
        ? null
        : (ps.classes.find((c) => c.name === ([...names][0] ?? "Default"))?.clearance ??
          ps.classes.find((c) => c.name === "Default")?.clearance ??
          0.2);
    cache.set(net, value);
    return value;
  };
  return {
    custom,
    clearance: Object.assign(
      (a: string, b: string) => {
        if (custom) return -Infinity;
        const ca = netClearance(a),
          cb = netClearance(b);
        if (ca === null || cb === null) return -Infinity;
        return Math.max(ps?.minClearance ?? 0, ca, cb);
      },
      custom || compositePossible
        ? {
            notice: custom
              ? "Project has custom copper-clearance rules: landing cuts are deferred to native KiCad DRC; no clearance was guessed."
              : "Any nets assigned to multiple net classes are deferred to native KiCad DRC for landing clearance; single-class nets use project clearances.",
          }
        : {},
    ),
  };
}
