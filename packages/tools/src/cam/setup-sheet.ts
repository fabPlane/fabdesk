/** Setup sheet: stock, workholding, work zero, tools, operations, cycle time. Markdown + simple PDF. */
import { CAM_SAFETY_BANNER, type CamJob, type CamOperation, type CamProfile, type CamSolid, type CamStock, type CamTool } from "./types";
import { materialRow } from "./materials";

export function setupMarkdown(opts: {
  solid: CamSolid;
  stock: CamStock;
  profile: CamProfile;
  operations: CamOperation[];
  tools: CamTool[];
  job: Pick<CamJob, "controller" | "engine" | "cycleMin" | "gcodeRel" | "stale">;
}): string {
  const { solid, stock, profile, operations, tools, job } = opts;
  const mat = materialRow(stock.material);
  const vise = profile.workholding;
  const lines = [
    `# CAM setup — ${solid.name}`,
    "",
    `> ${CAM_SAFETY_BANNER}`,
    "",
    "## Stock and workholding",
    "",
    `| | |`,
    `| --- | --- |`,
    `| Material | ${mat.label} |`,
    `| Stock (mm) | ${fmtBox(stock)} |`,
    `| Work zero | ${profile.workZero} (stock top) |`,
    `| Controller | ${job.controller} |`,
    `| Engine | ${job.engine} |`,
    `| Workholding | ${vise?.kind ?? "unspecified"}${vise?.viseWidthMm ? `, ${vise.viseWidthMm} mm vise` : ""}${vise?.parallelsMm !== undefined ? `, ${vise.parallelsMm} mm parallels` : ""}${vise?.note ? ` — ${vise.note}` : ""} |`,
    `| Safe Z | ${profile.safeZMm} mm |`,
    `| Tabs | ${profile.tabs.enabled ? `${profile.tabs.count} × ${profile.tabs.widthMm} × ${profile.tabs.thicknessMm} mm` : "none"} |`,
    `| Cycle time (est.) | ${formatMin(job.cycleMin)} |`,
    `| G-code | \`${job.gcodeRel}\` |`,
    "",
    "## Tools",
    "",
    "| T | Name | Kind | Ø mm | Flutes | Stickout mm | Substrate |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...tools.map(
      (t) =>
        `| ${t.number} | ${t.name} | ${t.kind} | ${t.diameterMm} | ${t.flutes} | ${t.stickoutMm} | ${t.substrate} |`,
    ),
    "",
    "## Operations",
    "",
    "| # | Operation | Tool | rpm | Feed mm/min | Vc m/min | fz mm | DOC mm | Est. |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...operations.map(
      (o, i) =>
        `| ${i + 1} | ${o.title} | T${o.toolNumber} | ${o.speeds.rpm} | ${o.speeds.feedMmMin} | ${o.speeds.surfaceMMin} | ${o.speeds.chipLoadMm} | ${o.speeds.docMm} | ${formatMin(o.estimatedMin)} |`,
    ),
    "",
    ...operations.flatMap((o) => [`### ${o.title}`, "", ...o.notes.map((n) => `- ${n}`), ""]),
    job.stale ? "**This setup is stale — the part changed. Regenerate G-code before cutting.**\n" : "",
  ];
  return lines.filter((l) => l !== "").join("\n") + "\n";
}

export function setupPdf(markdown: string, title: string): Uint8Array {
  const text = markdown
    .replace(/^#+\s+/gm, "")
    .replace(/[|*`>]/g, "")
    .split("\n")
    .map((l) => l.trimEnd())
    .slice(0, 80);
  const body = text
    .map((line, i) => {
      const y = 760 - i * 12;
      const safe = pdfEscape(line.slice(0, 110));
      return `BT /F1 9 Tf 40 ${y} Td (${safe}) Tj ET`;
    })
    .join("\n");
  const stream = `BT /F1 14 Tf 40 780 Td (${pdfEscape(title)}) Tj ET\n${body}`;
  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj`,
    `4 0 obj << /Length ${stream.length} >> stream\n${stream}\nendstream endobj`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
  ];
  let offset = 9;
  const offsets = [0];
  const chunks = ["%PDF-1.4\n"];
  for (const obj of objects) {
    offsets.push(offset);
    chunks.push(`${obj}\n`);
    offset += obj.length + 1;
  }
  const xrefAt = offset;
  const xref = [
    "xref",
    `0 ${objects.length + 1}`,
    "0000000000 65535 f ",
    ...offsets.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n `),
    "trailer << /Size " + (objects.length + 1) + " /Root 1 0 R >>",
    "startxref",
    String(xrefAt),
    "%%EOF",
  ].join("\n");
  chunks.push(xref);
  return new TextEncoder().encode(chunks.join(""));
}

function fmtBox(s: CamStock): string {
  return `${round(s.xmax - s.xmin)} × ${round(s.ymax - s.ymin)} × ${round(s.zmax - s.zmin)}`;
}

function formatMin(min: number): string {
  if (min < 1) return `${Math.round(min * 60)} s`;
  const m = Math.floor(min);
  const s = Math.round((min - m) * 60);
  return `${m} min ${s} s`;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function pdfEscape(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}
