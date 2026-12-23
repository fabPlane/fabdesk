import { clsx, type ClassValue } from "clsx";

export function cn(...inputs: ClassValue[]): string {
  return clsx(inputs);
}

export function isMac(platform?: string): boolean {
  if (platform) return platform === "darwin";
  const p = typeof navigator !== "undefined" ? navigator.platform : "";
  return /Mac|iPhone|iPad/.test(p);
}

export function modKey(platform?: string): string {
  return isMac(platform) ? "⌘" : "Ctrl";
}

export function formatRelative(iso: string): string {
  const d = new Date(iso);
  const diff = Date.now() - d.getTime();
  const m = Math.round(diff / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  const days = Math.round(h / 24);
  if (days < 7) return `${days}d`;
  return d.toLocaleDateString();
}

export type DateGroup = "Today" | "Yesterday" | "Older";

export function dateGroup(iso: string, now = new Date()): DateGroup {
  const d = new Date(iso);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (d.getTime() >= start) return "Today";
  if (d.getTime() >= start - 86_400_000) return "Yesterday";
  return "Older";
}

export function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

export function stringifyPretty(v: unknown, max = 20_000): string {
  let s: string;
  if (typeof v === "string") s = v;
  else {
    try {
      s = JSON.stringify(v, null, 2) ?? String(v);
    } catch {
      s = String(v);
    }
  }
  return s.length > max ? `${s.slice(0, max)}\n… (${s.length - max} more chars)` : s;
}

export function mimeFromPath(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const table: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    svg: "image/svg+xml",
    webp: "image/webp",
    pdf: "application/pdf",
    json: "application/json",
    md: "text/markdown",
    txt: "text/plain",
    tsx: "text/plain",
    ts: "text/plain",
    kicad_pcb: "text/plain",
    kicad_sch: "text/plain",
    glb: "model/gltf-binary",
    mp4: "video/mp4",
    webm: "video/webm",
  };
  return table[ext] ?? "application/octet-stream";
}

export function isImagePath(path: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg)$/i.test(path);
}

export function isVideoPath(path: string): boolean {
  return /\.(mp4|webm|gif)$/i.test(path);
}

export function basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;

export function isWindowsDrivePath(value: string): boolean {
  return WINDOWS_DRIVE_RE.test(value);
}

function normalizeFsPath(value: string): string {
  let normalized = value.replace(/\\/g, "/");
  // Normalize file:///C:/... pathname form ("/C:/...") to "C:/...".
  if (/^\/[a-zA-Z]:\//.test(normalized)) normalized = normalized.slice(1);
  // Collapse redundant slashes (preserving leading "/" for POSIX paths).
  normalized = normalized.replace(/\/{2,}/g, "/");
  return normalized;
}

function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function localFilePath(value: string): string | null {
  if (value.startsWith("file://")) {
    try {
      return normalizeFsPath(decodeURIComponent(new URL(value).pathname));
    } catch {
      return null;
    }
  }
  if (isWindowsDrivePath(value)) {
    return normalizeFsPath(safeDecodeUri(value));
  }
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if ((url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1") && url.pathname.startsWith("/Users/")) {
        return normalizeFsPath(decodeURIComponent(url.pathname));
      }
    } catch {
      return null;
    }
  }
  return value.startsWith("/") ? normalizeFsPath(safeDecodeUri(value)) : null;
}

function hasParentTraversal(relPath: string): boolean {
  return relPath.split("/").some((segment) => segment === "..");
}

export function projectRelativePath(path: string, projectRoot?: string | null): string | null {
  const trimmed = path.trim();
  if (!trimmed) return null;
  if (!isWindowsDrivePath(trimmed) && !/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !trimmed.startsWith("/") && !trimmed.startsWith("#")) {
    const rel = safeDecodeUri(trimmed.replace(/\\/g, "/")).replace(/^\.\/+/, "");
    return rel && !hasParentTraversal(rel) ? rel : null;
  }
  const local = localFilePath(trimmed);
  if (!local || !projectRoot) return null;
  const root = normalizeFsPath(projectRoot).replace(/\/+$/, "");
  const isWin = isWindowsDrivePath(root) || isWindowsDrivePath(local);
  const cmpLocal = isWin ? `${local[0]!.toLowerCase()}${local.slice(1)}` : local;
  const cmpRoot = isWin ? `${root[0]!.toLowerCase()}${root.slice(1)}` : root;
  if (cmpLocal === cmpRoot) return "";
  if (!cmpLocal.startsWith(`${cmpRoot}/`)) return null;
  const rel = local.slice(root.length + 1);
  return hasParentTraversal(rel) ? null : rel;
}
