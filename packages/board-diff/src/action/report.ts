/**
 * Pure half of the PCB diff GitHub Action: turn pairs of `.kicad_pcb` revisions into drawings and
 * the Markdown for a pull-request comment. No git, network or filesystem here, so it is testable.
 */
import {
  boardChangeRegion,
  boardDrawingSvg,
  boardOutlineChange,
  boardPairDrawings,
  boardPairFrame,
  boardSize,
  compareBoardPair,
  normalizeBoardOrigin,
  type BoardBox,
  type BoardPartChange,
} from "../board-pair";
import { diffSummary } from "../diff";
import { assertKicadPcbText, snapshotFromKicadPcb } from "../kicad-pcb";
import type { BoardDiff } from "../types";

export const COMMENT_MARKER = "<!-- fabplane-pcb-diff -->";

export type IssueComment = { id: number; body?: string | null; html_url?: string; user?: { type?: string } | null };

/**
 * The comment the action keeps up to date: one that starts with the marker, preferring one written
 * by a bot, so a person who quotes the report is never the one edited.
 */
export function findStickyComment(comments: IssueComment[]): IssueComment | undefined {
  const ours = comments.filter((comment) => (comment.body ?? "").trimStart().startsWith(COMMENT_MARKER));
  return ours.find((comment) => comment.user?.type === "Bot") ?? ours[0];
}

export type BoardFileStatus = "added" | "modified" | "removed" | "renamed";

export type BoardFileChange = {
  path: string;
  /** Path at the base revision when the file was renamed. */
  previousPath?: string;
  status: BoardFileStatus;
  /** File text at each revision; absent on the side where the file does not exist. */
  before?: string;
  after?: string;
};

export type BoardImageName = "before" | "after" | "detail-before" | "detail-after";

export type BoardReport = {
  path: string;
  previousPath?: string;
  status: BoardFileStatus;
  /** Filesystem- and URL-safe folder name, unique within one run. */
  slug: string;
  /** One-line summary of what changed. */
  headline: string;
  /** False when the file changed but nothing the diff understands did (formatting, metadata, silkscreen). */
  hasDesignChange: boolean;
  size?: { width: number; height: number };
  previousSize?: { width: number; height: number };
  parts: BoardPartChange[];
  nets: { added: string[]; removed: string[]; changed: string[] };
  images: Partial<Record<BoardImageName, string>>;
  error?: string;
};

const DETAIL_MAX_AREA_SHARE = 0.3;
const DETAIL_MIN_SIDE_MM = 8;

/** Padded, not-too-thin crop around the changed region, or null when it would show most of the board anyway. */
export function detailBox(region: BoardBox | null, frame: BoardBox): BoardBox | null {
  if (!region) return null;
  const pad = Math.max(2, Math.max(region.maxX - region.minX, region.maxY - region.minY) * 0.2);
  let width = region.maxX - region.minX + pad * 2, height = region.maxY - region.minY + pad * 2;
  width = Math.max(width, DETAIL_MIN_SIDE_MM, height * 0.5);
  height = Math.max(height, DETAIL_MIN_SIDE_MM, width * 0.5);
  const frameArea = (frame.maxX - frame.minX) * (frame.maxY - frame.minY);
  if (!(frameArea > 0) || width * height > frameArea * DETAIL_MAX_AREA_SHARE) return null;
  const cx = (region.minX + region.maxX) / 2, cy = (region.minY + region.maxY) / 2;
  return { minX: cx - width / 2, minY: cy - height / 2, maxX: cx + width / 2, maxY: cy + height / 2 };
}

function slugify(path: string, taken: Set<string>): string {
  const base = path.replace(/\.kicad_pcb$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(-60) || "board";
  let slug = base;
  for (let n = 2; taken.has(slug); n += 1) slug = `${base}-${n}`;
  taken.add(slug);
  return slug;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

function headlineOf(parts: BoardPartChange[], diff: BoardDiff): string {
  const s = diffSummary(diff);
  const count = (kind: BoardPartChange["kind"]) => parts.filter((p) => p.kind === kind).length;
  const bits: string[] = [];
  const push = (n: number, text: string) => {
    if (n > 0) bits.push(text);
  };
  for (const kind of ["added", "removed", "moved", "changed", "renamed"] as const) {
    push(count(kind), `${plural(count(kind), "part")} ${kind}`);
  }
  push(s.tracksAdded + s.tracksRemoved, `tracks +${s.tracksAdded} / −${s.tracksRemoved}`);
  push(s.viasAdded + s.viasRemoved + s.viasChanged, `vias +${s.viasAdded} / −${s.viasRemoved}${s.viasChanged ? ` / ~${s.viasChanged}` : ""}`);
  push(s.zonesAdded + s.zonesRemoved + s.zonesChanged, `zones +${s.zonesAdded} / −${s.zonesRemoved}${s.zonesChanged ? ` / ~${s.zonesChanged}` : ""}`);
  push(s.netsAdded + s.netsRemoved + s.netsChanged, `nets +${s.netsAdded} / −${s.netsRemoved}${s.netsChanged ? ` / ~${s.netsChanged}` : ""}`);
  return bits.join(" · ");
}

const LFS_POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\b/;

function parse(text: string) {
  if (LFS_POINTER.test(text.trimStart())) {
    throw new Error("this file is a Git LFS pointer, not board text: the action reads committed blobs and cannot draw boards stored in Git LFS");
  }
  assertKicadPcbText(text);
  return snapshotFromKicadPcb(text);
}

export function buildBoardReport(change: BoardFileChange, taken: Set<string> = new Set()): BoardReport {
  const base = {
    path: change.path,
    ...(change.previousPath ? { previousPath: change.previousPath } : {}),
    status: change.status,
    slug: slugify(change.path, taken),
    parts: [] as BoardPartChange[],
    nets: { added: [] as string[], removed: [] as string[], changed: [] as string[] },
    images: {} as BoardReport["images"],
  };
  try {
    if (change.after === undefined) {
      const size = change.before === undefined ? null : boardSize(parse(change.before));
      return { ...base, headline: "Board removed", hasDesignChange: true, ...(size ? { previousSize: size } : {}) };
    }
    if (change.before === undefined) {
      const board = normalizeBoardOrigin(parse(change.after));
      const size = boardSize(board);
      return {
        ...base,
        headline: `New board · ${plural(board.components.length, "part")} · ${plural(board.tracks.length, "track")} · ${plural(board.vias.length, "via")}`,
        hasDesignChange: true,
        ...(size ? { size } : {}),
        images: { after: boardDrawingSvg(board) },
      };
    }
    const comparison = compareBoardPair(parse(change.before), parse(change.after));
    const { diff, changes } = comparison;
    const size = boardSize(comparison.to), previousSize = boardSize(comparison.from);
    const resized = !!size !== !!previousSize || (!!size && !!previousSize && (size.width !== previousSize.width || size.height !== previousSize.height));
    // The Edge.Cuts geometry itself, so a cutout or a reshaped edge inside the same bounds counts.
    const outline = boardOutlineChange(comparison);
    const outlineChanged = resized || outline.added.length > 0 || outline.removed.length > 0;
    const headline = [headlineOf(changes, diff), ...(outlineChanged ? ["outline changed"] : [])].filter(Boolean).join(" · ");
    const hasDesignChange = headline !== "";
    const images: BoardReport["images"] = {};
    if (hasDesignChange) {
      const pair = boardPairDrawings(comparison);
      images.before = pair.from;
      images.after = pair.to;
      const box = detailBox(boardChangeRegion(comparison), boardPairFrame(comparison));
      if (box) {
        const detail = boardPairDrawings(comparison, { box });
        images["detail-before"] = detail.from;
        images["detail-after"] = detail.to;
      }
    }
    return {
      ...base,
      headline: headline === "outline changed" ? "Outline changed" : headline || "No part, copper or net changes",
      hasDesignChange,
      ...(size ? { size } : {}),
      ...(resized && previousSize ? { previousSize } : {}),
      parts: changes,
      nets: {
        added: diff.nets.added.map((n) => n.name),
        removed: diff.nets.removed.map((n) => n.name),
        changed: diff.nets.changed.map((n) => n.name),
      },
      images,
    };
  } catch (error) {
    return { ...base, headline: "Could not read this board", hasDesignChange: true, error: error instanceof Error ? error.message : String(error) };
  }
}

export function buildBoardReports(changes: BoardFileChange[]): BoardReport[] {
  const taken = new Set<string>();
  return changes.map((change) => buildBoardReport(change, taken));
}

/**
 * Board files come from the pull request, so every string taken from one is rendered as inline
 * code: no mentions, links, HTML or table breaks can reach the comment.
 */
export function code(text: string, max = 60): string {
  const clean = text.replace(/[`|\s]+/g, " ").trim();
  const cut = clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  return cut ? `\`${cut}\`` : "";
}

const mm = (value: number) => `${Math.round(value * 100) / 100}`;
const sizeText = (size: { width: number; height: number }) => `${mm(size.width)} × ${mm(size.height)} mm`;

function partRow(part: BoardPartChange): string {
  const ref = part.kind === "renamed" ? `${code(part.fromRef ?? "")} → ${code(part.toRef ?? "")}` : code(part.toRef ?? part.fromRef ?? "");
  const reasons = part.reasons.filter((reason) => reason !== part.kind && reason !== "reference");
  const what = reasons.length ? `${part.kind} (${reasons.join(", ")})` : part.kind;
  const delta = part.distance ? `${mm(part.distance)} mm (Δx ${mm(part.dx ?? 0)}, Δy ${mm(part.dy ?? 0)})` : "";
  return `| ${ref} | ${what} | ${code(part.value ?? "")} | ${code(part.footprint ?? "")} | ${delta} |`;
}

function nameList(label: string, names: string[], max: number): string[] {
  if (!names.length) return [];
  const shown = names.slice(0, max).map((name) => code(name)).join(", ");
  return [`**${label}:** ${shown}${names.length > max ? ` … +${names.length - max} more` : ""}`, ""];
}

export type RenderOptions = {
  title?: string;
  base?: string;
  head?: string;
  /** URL for one image of one board, or undefined when images were not published. */
  imageUrl?: (report: BoardReport, name: BoardImageName) => string | undefined;
  /** Shown when images exist but could not be published (fork pull requests). */
  artifactNote?: string;
  maxBoardsWithImages?: number;
  maxPartRows?: number;
  maxNetNames?: number;
};

function imageTable(report: BoardReport, names: [BoardImageName, string][], opts: RenderOptions): string[] {
  const cells = names.flatMap(([name, label]) => {
    const url = report.images[name] ? opts.imageUrl?.(report, name) : undefined;
    return url ? [{ label, url }] : [];
  });
  if (!cells.length) return [];
  const width = cells.length > 1 ? 420 : 640;
  return [
    `| ${cells.map((c) => c.label).join(" | ")} |`,
    `| ${cells.map(() => ":---:").join(" | ")} |`,
    `| ${cells.map((c) => `<img src="${c.url}" alt="${c.label}" width="${width}">`).join(" | ")} |`,
    "",
  ];
}

function boardSection(report: BoardReport, withImages: boolean, opts: RenderOptions): string[] {
  const lines: string[] = [];
  const renamed = report.previousPath ? ` (was ${code(report.previousPath, 120)})` : "";
  lines.push(`### ${code(report.path, 120)}${renamed}`, "");
  const size = report.size
    ? report.previousSize ? ` · ${sizeText(report.previousSize)} → ${sizeText(report.size)}` : ` · ${sizeText(report.size)}`
    : "";
  lines.push(`**${report.headline}**${size}`, "");
  if (report.error) lines.push(`> ${code(report.error, 200)}`, "");
  if (withImages) {
    lines.push(...imageTable(report, [["before", "Before"], ["after", report.status === "added" ? "Board" : "After"]], opts));
    lines.push(...imageTable(report, [["detail-before", "Detail · before"], ["detail-after", "Detail · after"]], opts));
  }
  if (report.parts.length) {
    const max = opts.maxPartRows ?? 30;
    lines.push(`<details><summary>Part changes (${report.parts.length})</summary>`, "");
    lines.push("| Ref | Change | Value | Footprint | Moved |", "| --- | --- | --- | --- | --- |");
    lines.push(...report.parts.slice(0, max).map(partRow));
    if (report.parts.length > max) lines.push("", `… and ${report.parts.length - max} more`);
    lines.push("", "</details>", "");
  }
  const nets = [
    ...nameList("Nets added", report.nets.added, opts.maxNetNames ?? 20),
    ...nameList("Nets removed", report.nets.removed, opts.maxNetNames ?? 20),
    ...nameList("Nets rewired", report.nets.changed, opts.maxNetNames ?? 20),
  ];
  if (nets.length) lines.push("<details><summary>Net changes</summary>", "", ...nets, "</details>", "");
  return lines;
}

/** Markdown for the pull-request comment and the job summary. */
export function renderMarkdown(reports: BoardReport[], opts: RenderOptions = {}): string {
  const lines: string[] = [COMMENT_MARKER, `## ${opts.title ?? "PCB diff"}`, ""];
  if (opts.base && opts.head) lines.push(`\`${opts.base.slice(0, 10)}\` → \`${opts.head.slice(0, 10)}\``, "");
  const shown = reports.filter((r) => r.hasDesignChange);
  const quiet = reports.filter((r) => !r.hasDesignChange);
  if (!reports.length) {
    lines.push("No board files changed.", "");
    return lines.join("\n");
  }
  lines.push(`**${plural(shown.length, "changed board")}**${quiet.length ? ` · ${quiet.length} touched without design changes` : ""}`, "");
  const hasImages = shown.some((r) => Object.keys(r.images).length > 0);
  const published = hasImages && shown.some((r) => (Object.keys(r.images) as BoardImageName[]).some((name) => opts.imageUrl?.(r, name)));
  if (published) {
    lines.push("Grey is unchanged. Red copper was removed, green copper was added; red, green and amber parts were removed, added, and moved or edited.", "");
  } else if (hasImages && opts.artifactNote) {
    lines.push(opts.artifactNote, "");
  }
  const maxImages = opts.maxBoardsWithImages ?? 8;
  shown.forEach((report, index) => lines.push(...boardSection(report, index < maxImages, opts)));
  if (shown.length > maxImages) lines.push(`Drawings are shown for the first ${maxImages} boards only.`, "");
  if (quiet.length) {
    lines.push("<details><summary>Files touched without design changes</summary>", "");
    lines.push(...quiet.map((r) => `- ${code(r.path, 120)}${r.previousPath ? ` (renamed from ${code(r.previousPath, 120)})` : ""}`), "", "</details>", "");
  }
  return lines.join("\n");
}
