import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/db";
import { downloadOrigin, macDownloadId } from "../src/download-origin";
import { Funnel } from "../src/funnel";

const id = "0123456789abcdef0123456789abcdef";
const dir = () => mkdtempSync(join(tmpdir(), "fabdesk-origin-"));

test("only the app's exact quarantine event and one trusted DMG token", () => {
  const path = join(dir(), "fixture.sqlite");
  const db = new Database(path);
  const url = "https://downloads.fabplane.com/desktop/v1/fabplane-arm64.dmg?fp_dl=" + id;
  const key = crypto.randomUUID();
  const attr = "0183;123;Safari;" + key;
  try {
    db.run("CREATE TABLE LSQuarantineEvent(LSQuarantineEventIdentifier TEXT, LSQuarantineDataURLString TEXT)");
    const insert = db.prepare("INSERT INTO LSQuarantineEvent VALUES (?, ?)");
    insert.run(crypto.randomUUID(), url);
    expect(macDownloadId(attr, path)).toBeUndefined();
    for (const bad of [url + "&fp_dl=" + id, url.replace(".com/", ".com.invalid/"), url + "a", url.replace(".dmg", ".zip")]) {
      insert.run(key, bad);
      expect(macDownloadId(attr, path)).toBeUndefined();
      db.run("DELETE FROM LSQuarantineEvent");
    }
    insert.run(key, url);
    expect(macDownloadId(attr, path)).toBe(id);
    expect(macDownloadId("malformed", path)).toBeUndefined();
    insert.run(key, url);
    expect(macDownloadId(attr, path)).toBeUndefined();
  } finally { db.close(); }
});

test("Windows token is single use and malformed markers are ignored", () => {
  const root = dir();
  const core = join(root, "fabdesk-core.exe");
  const marker = join(root, "download-id");
  writeFileSync(marker, id);
  expect(downloadOrigin("win32", core)).toBe(id);
  expect(downloadOrigin("win32", core)).toBeUndefined();
  writeFileSync(marker, "x".repeat(32));
  expect(downloadOrigin("win32", core)).toBeUndefined();
});

test("first launch only, with opt-out and upgrade protection", async () => {
  for (const mode of ["new", "disabled", "existing", "no-key"]) {
    const store = await Store.open(join(dir(), "core.sqlite"));
    const events: string[] = [];
    let reads = 0;
    const origin = () => { reads++; return id; };
    const funnel = new Funnel({
      store, env: { POSTHOG_KEY: mode === "no-key" ? "" : "phc_fixture" },
      fetch: Object.assign(async (_: unknown, init?: RequestInit) => {
        events.push(String(init?.body));
        return new Response("{}");
      }, { preconnect: fetch.preconnect }),
    });
    try {
      if (mode === "existing") funnel.record("onboarding_app_launched");
      if (mode === "disabled") store.settings.patch({ productAnalytics: false });
      funnel.recordLaunch(origin);
      store.settings.patch({ productAnalytics: true });
      funnel.resetIdentity();
      funnel.recordLaunch(origin);
      await funnel.flush();
      expect(reads).toBe(mode === "new" ? 1 : 0);
      expect(events.filter(e => e.includes(id))).toHaveLength(reads);
      if (mode === "new") expect(JSON.parse(events[0]!).properties.fp_download_id).toBe(id);
    } finally { store.close(); }
  }
});
