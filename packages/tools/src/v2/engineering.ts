import { createHash } from "node:crypto";
import { readdir, readFile, lstat } from "node:fs/promises";
import { join, relative } from "node:path";
import { parseSexpr, readBoard, release } from "@fabdesk/board-workflow";
import { jailPath } from "../fs";

export function electrical(text: string, currents?: Record<string, number>) {
  const result = release.electricalScreen(parseSexpr(text), currents);
  const { pairs, decoupling, power } = result;
  const lines = [
    `Electrical screen: ${pairs.length} candidate pairs, ${power.length} candidate rails, ${decoupling.length} IC supply pads. ${result.scope}`,
  ];
  for (const p of pairs.slice(0, 3))
    lines.push(
      `  ${p.positive.net}/${p.negative.net}: Δ ${p.deltaMm.toFixed(4)} mm${p.asymmetric ? " (unequal via counts or layers)" : ""}`,
    );
  for (const d of decoupling.slice(0, 3))
    lines.push(
      `  ${d.pin} ${d.rail}: ${d.nearest ? d.nearest.ref + " " + d.nearest.mm.toFixed(2) + " mm" : "no grounded capacitor candidate"}`,
    );
  for (const rail of power.filter((p) => p.amps).slice(0, 6)) {
    lines.push(
      `  ${rail.net} ${rail.amps} A: ` +
        (rail.layers
          .map(
            (l) =>
              `${l.layer} min ${l.minWidthMm} mm, full-current estimate ${l.fullCurrentWidthMm?.toFixed(3) ?? "unknown"} mm`,
          )
          .join(", ") || "no straight tracks"),
    );
  }
  return {
    result,
    lines,
    inline: {
      ...result,
      pairs: pairs.slice(0, 8),
      decoupling: decoupling.slice(0, 8),
      power: power.slice(0, 8),
      counts: { pairs: pairs.length, decoupling: decoupling.length, power: power.length },
    },
  };
}

export async function readCam(project: string, dir: string, text: string, jlc: boolean) {
  const inputs: Record<string, string> = {};
  let bytes = 0;
  const files: release.PlotSet = { copper: [], plated: "", nonplated: "" };
  const base = await jailPath(project, dir);
  const entries = await readdir(base);
  const folders = entries.includes("gerbers") && entries.includes("drill") ? ["gerbers", "drill"] : [""];
  for (const folder of folders) {
    const path = await jailPath(project, join(base, folder));
    for (const name of await readdir(path)) {
      const kind = /-NPTH\.drl$/i.test(name)
        ? "nonplated"
        : /-PTH\.drl$/i.test(name)
          ? "plated"
          : /-(?:F|B|In\d+)_Cu\.(?:gbr|gtl|gbl|g\d+)$/i.test(name)
            ? "copper"
            : null;
      if (!kind) continue;
      const f = await jailPath(project, join(path, name));
      const st = await lstat(f);
      if (!st.isFile() || (bytes += st.size) > 16 * 1024 * 1024)
        throw Error("Expected regular CAM files up to 16 MiB total");
      const data = await readFile(f, "utf8");
      inputs[relative(project, f)] = createHash("sha256").update(data).digest("hex");
      if (kind === "copper") files.copper.push(data);
      else if (files[kind]) throw Error("Multiple sets of drills");
      else files[kind] = data;
    }
  }
  const board = readBoard(parseSexpr(text), { includeAllLands: true });
  const audit = release.auditPlots(board, files, jlc);
  const { opens, shorts, missingCount, referenceExceptions, gaps } = audit;
  const lines = [
    `CAM screen: ${opens.length} open nets, ${shorts.length} shorted groups, ${missingCount} missing probes. ${audit.scope}`,
  ];
  if (opens.length) lines.push("  Open nets: " + opens.slice(0, 5).join(", "));
  for (const group of shorts.slice(0, 3)) lines.push("  Connected nets: " + group.join(", "));
  if (missingCount) lines.push("  Missing: " + audit.missing.slice(0, 5).join(", "));
  for (const g of gaps.filter((g) => g.below || g.limitMm === null))
    lines.push(
      `  ${g.rule} hole-to-copper: ${g.minimumMm.toFixed(4)} mm${g.limitMm === null ? " (unassessed)" : " < " + g.limitMm + " mm"} on L${g.layer} near ${g.xy.join(",")} (${g.other})`,
    );
  for (const e of referenceExceptions.slice(0, 5))
    lines.push(
      `  Check reference under ${e.net}: ${e.mm.toFixed(2)} mm over ${e.under} on L${e.layer}, near ${e.xy.map((x) => x.toFixed(3)).join(",")}`,
    );
  return {
    result: { ...audit, inputs },
    lines,
    inline: {
      ...audit,
      status: "screened",
      opens: opens.slice(0, 10),
      shorts: shorts.slice(0, 10),
      referenceExceptions: referenceExceptions.slice(0, 10),
      counts: { opens: opens.length, shorts: shorts.length, referenceExceptions: referenceExceptions.length },
    },
  };
}
