import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { readFileSync, lstatSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const TOKEN = /^[0-9a-f]{32}$/;
const EVENT_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Only look up the event attached to our own app. Never search by time or scan other downloads. */
export function macDownloadId(attribute: string, path: string): string | undefined {
  const key = attribute.trim().split(";")[3];
  if (!key || !EVENT_ID.test(key)) return;
  const db = new Database(path, { readonly: true });
  try {
    const rows = db.query<{url: string}, [string]>(
      "SELECT LSQuarantineDataURLString AS url FROM LSQuarantineEvent " +
      "WHERE LSQuarantineEventIdentifier = ? AND LSQuarantineDataURLString LIKE 'https://downloads.fabplane.com/desktop/%' LIMIT 2",
    ).all(key);
    if (rows.length !== 1 || !rows[0]) return;
    const url = new URL(rows[0].url);
    if (url.origin !== "https://downloads.fabplane.com" || url.username || url.password ||
        !/^\/desktop\/[\w.-]+\/[\w.-]+\.dmg$/.test(url.pathname)) return;
    const ids = url.searchParams.getAll("fp_dl");
    if (ids.length === 1 && ids[0] && TOKEN.test(ids[0])) return ids[0];
  } finally {
    db.close();
  }
}

/** Called only on a first release launch with onboarding analytics enabled. */
export function downloadOrigin(platform = process.platform, core = process.execPath): string | undefined {
  try {
    if (platform === "darwin") {
      const bundle = resolve(dirname(core), "../../..");
      if (!bundle.endsWith(".app")) return;
      const metadata = execFileSync("/usr/bin/xattr", ["-p", "com.apple.quarantine", bundle], {
        encoding: "utf8", timeout: 1000, maxBuffer: 1024, stdio: ["ignore", "pipe", "ignore"],
      });
      return macDownloadId(metadata, join(homedir(), "Library/Preferences/com.apple.LaunchServices.QuarantineEventsV2"));
    }
    if (platform === "win32") {
      const marker = join(dirname(core), "download-id");
      const info = lstatSync(marker);
      if (!info.isFile() || info.size !== 32) return;
      const token = readFileSync(marker, "utf8");
      unlinkSync(marker);
      if (TOKEN.test(token)) return token;
    }
  } catch {
    // Missing metadata, unsupported browser or denied access: launch normally.
  }
  return undefined;
}
