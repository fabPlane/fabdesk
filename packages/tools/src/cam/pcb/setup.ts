/** Setup sheet for a PCB milling job: blank, tools, files in run order, flip/registration procedure, rivets. */
import { CAM_SAFETY_BANNER } from "../types";
import type { PcbPlan } from "./plan";
import { rivetHoleMm } from "./plan";

const r2 = (n: number) => Math.round(n * 100) / 100;

export function pcbSetupMarkdown(plan: PcbPlan, opts: { inputs: string[]; generatedAt: string; cycleMin: Record<string, number> }): string {
  const s = plan.settings;
  const m = plan.machine;
  const p = plan.placement;
  const rivets = plan.holes.filter((h) => h.rivet);
  const vias = plan.holes.filter((h) => h.kind === "via");
  const comps = plan.holes.filter((h) => h.kind === "component");
  const mounting = plan.holes.filter((h) => h.kind === "mounting");
  const flipLine =
    p.flipAxis === "x"
      ? `left-to-right, about the vertical line X = ${r2(p.stockW / 2)} mm`
      : `front-to-back, about the horizontal line Y = ${r2(p.stockH / 2)} mm`;
  const L: string[] = [];
  L.push(`# PCB milling setup — ${plan.name}`, "", `> ${CAM_SAFETY_BANNER}`, "");
  L.push("## Machine and blank", "");
  L.push("| | |", "| --- | --- |");
  L.push(`| Machine | ${m.label} (${m.model}), ${m.workAreaMm.x} × ${m.workAreaMm.y} × ${m.workAreaMm.z} mm, spindle ${m.spindleRpm.min}–${m.spindleRpm.max} rpm, ${m.atc ? "tool changer" : "manual tool change (M6 pauses)"} |`);
  L.push(`| Board | ${plan.board.widthMm} × ${plan.board.heightMm} mm, ${plan.doubleSided ? "2 layers" : `1 layer (${plan.sides[0]})`} |`);
  L.push(`| Blank | ${p.stockW} × ${p.stockH} mm copper clad, ${s.stock.thicknessMm} mm thick (${s.stock.marginMm} mm margin) |`);
  L.push(`| Work zero | X0 Y0 = front-left corner of the blank; Z0 = copper top (probe it) |`);
  L.push(`| Isolation | ${plan.tools[0]!.name}: ${plan.isolation.cutWidthMm} mm wide at ${s.isolation.depthMm} mm, ${s.isolation.passes} pass(es), ${Math.round(s.isolation.overlap * 100)} % overlap (offsets ${plan.isolation.offsetsMm.join(", ")} mm), ${s.isolation.direction} |`);
  L.push(`| Auto-level | ${s.autoLevel.mode === "in_file" ? "M495 grid at the top of each isolation file" : s.autoLevel.mode === "controller" ? "tick Auto Leveling in Makera Controller with the grid below" : "off"} |`);
  if (plan.doubleSided) L.push(`| Flip | ${flipLine} |`);
  L.push(`| Inputs | ${opts.inputs.map((i) => `\`${i}\``).join(", ")} |`);
  L.push("");
  L.push("## Tools", "");
  L.push("| T | Tool | Used for |", "| --- | --- | --- |");
  for (const t of plan.tools) L.push(`| T${t.number} | ${t.name} | ${t.use.join("; ") || "—"} |`);
  L.push("", `The ${m.label} has no tool changer: at every \`M6 T<n>\` the machine stops in its Tool state. Fit the tool named in the comment above that line, confirm on the machine, and let it measure the tool before cutting continues.`, "");
  L.push("## Holes", "");
  L.push("| Hole | Count | Cut Ø mm | Method |", "| --- | --- | --- | --- |");
  for (const g of plan.drillGroups) L.push(`| ${g.kinds.join(" + ")} | ${g.count} | ${g.wantMm} | ${g.method === "drill" ? `${g.bitMm} mm drill` : "end mill (helical)"}${g.note ? ` — ${g.note}` : ""} |`);
  for (const h of plan.registration) L.push(`| registration pin | 1 | ${h.cutMm} | at X${h.x} Y${h.y}, ${r2(s.stock.thicknessMm + s.registration.spoilboardDepthMm)} mm deep |`);
  L.push("");
  L.push(`Vias: ${vias.length}${rivets.length ? `, drilled ${rivetHoleMm(s.rivets)} mm for ${s.rivets.outerDiameterMm} mm rivets (+${s.rivets.clearanceMm} mm clearance)` : ""}. Component holes: ${comps.length}${s.rivets.includeComponentHoles ? " (riveted)" : " (solder the lead on both sides where it has copper on both)"}. Mounting holes: ${mounting.length}.`);
  if (plan.slots.length) L.push("", `**${plan.slots.length} slot(s) are not milled by this version.**`);
  L.push("", "## Run order", "");
  let step = 1;
  for (const f of plan.files) {
    L.push(`### ${step++}. \`${f.name}\` — ${f.title}`, "");
    for (const b of f.before) L.push(`- ${b}`);
    const al = plan.autoLevel[f.side];
    if (f.opIds.some((id) => id.startsWith("iso-")) && al && s.autoLevel.mode !== "off")
      L.push(`- Auto-level ${al.nx} × ${al.ny} points over X${al.x} Y${al.y}, ${al.w} × ${al.h} mm${s.autoLevel.mode === "in_file" ? " (in the file, M495; the machine asks for the wireless probe)" : " (Makera Controller → Auto Leveling)"}.`);
    for (const id of f.opIds) {
      const op = plan.ops.find((o) => o.id === id)!;
      L.push(`- ${op.title}.`);
    }
    if (opts.cycleMin[f.name] !== undefined) L.push(`- Estimated ${formatMin(opts.cycleMin[f.name]!)} of motion (excluding tool changes and probing).`);
    L.push("");
  }
  if (plan.doubleSided) {
    L.push("## Flip and registration", "");
    L.push(
      `1. Run \`${plan.files[0]!.name}\` with the blank taped flat to the spoilboard. It drills ${plan.registration.length} pin holes (${s.registration.pinDiameterMm} mm) through the blank and ${s.registration.spoilboardDepthMm} mm into the spoilboard, on the flip line.`,
      "2. Do not insert the pins yet: pins sticking up would be hit while the top side is cut.",
      "3. Mill the top side and drill every hole while the blank is in its first position.",
      `4. Take the blank off, clean the chips out of the spoilboard holes and press ${s.registration.pinDiameterMm} mm dowel pins into them. Pins must not stand higher than the blank (${r2(s.registration.spoilboardDepthMm + s.stock.thicknessMm)} mm long at most), or trim them.`,
      `5. Turn the blank over ${flipLine}, and lower it onto the pins. The pins sit off-centre along the flip line, so the blank only fits the correct way round; if it does not drop onto both pins, it is turned the wrong way.`,
      "6. Tape it down again. Keep X0 Y0 exactly as before; only probe Z0 on the new copper top.",
      "7. Run the bottom isolation file (it is mirrored for you) and the cutout.",
      "",
    );
  }
  if (rivets.length) {
    L.push("## Via rivets", "");
    L.push(
      `- ${rivets.length} hole(s) are drilled ${rivetHoleMm(s.rivets)} mm for ${s.rivets.outerDiameterMm} mm rivets. Push each rivet in from the top, set it from the bottom with the rivet punch, and solder the flange to the pad on both sides.`,
      `- The via pads should be at least ${s.rivets.flangeDiameterMm} mm wide so the flange has copper to sit on.`,
      "",
    );
  }
  if (plan.warnings.length) {
    L.push("## Check before cutting", "");
    for (const w of plan.warnings) L.push(`- ${w}`);
    L.push("");
  }
  L.push("## G-code dialect", "");
  for (const n of m.notes) L.push(`- ${n}`);
  L.push("", "Sources:", ...m.sources.map((src) => `- [${src.label}](${src.url})`), "");
  L.push(`_Generated ${opts.generatedAt}._`, "");
  return L.join("\n");
}

function formatMin(min: number): string {
  if (min < 1) return `${Math.round(min * 60)} s`;
  const whole = Math.floor(min);
  return `${whole} min ${Math.round((min - whole) * 60)} s`;
}
