import { expect, test } from "bun:test";
import { act } from "react";
import { nullHost, type HostAdapter } from "@fabdesk/client-core";
import type { UpdateCheckResult, UpdateDownloadState } from "@fabdesk/protocol";
// @ts-expect-error The test-only root jsdom dependency has no type declarations.
import { JSDOM } from "jsdom";
import { CoreStatusScreen } from "../app/CoreStatusScreen";
import { UpdateNotice } from "./UpdateNotice";

const current: UpdateCheckResult = {
  checkedAt: "2026-12-26T00:00:00.000Z",
  currentVersion: "0.4.78",
  latest: null,
  updateAvailable: false,
  asset: null,
  downloadPageUrl: "https://fabplane.com/download",
};
const asset = {
  platform: "darwin", arch: "arm64", kind: "dmg", filename: "fabPlane.dmg",
  url: "https://downloads.fabplane.com/fabPlane.dmg", size: 1048576, sha256: "a".repeat(64),
} as const;
const newer: UpdateCheckResult = {
  ...current,
  latest: { version: "0.4.80", assets: [asset] } as unknown as NonNullable<UpdateCheckResult["latest"]>,
  updateAvailable: true,
  asset,
};

/** A host like the Electron one: results and download progress arrive as events. */
function fakeHost(next: UpdateCheckResult) {
  let onStatus: (r: UpdateCheckResult) => void = () => {};
  let onDownload: (s: UpdateDownloadState) => void = () => {};
  const calls: string[] = [];
  const host: HostAdapter = {
    ...nullHost,
    openExternal: (url) => void calls.push(url),
    updateStatus: async () => null,
    checkForUpdates: async () => { calls.push("check"); onStatus(next); return next; },
    onUpdateStatus: (cb) => { onStatus = cb; return () => {}; },
    updateDownloadState: async () => ({ state: "idle" }),
    downloadUpdate: async () => {
      calls.push("download");
      const done: UpdateDownloadState = { state: "done", version: "0.4.80", filename: "f.zip", path: "/f.zip", sha256: "a", restart: true };
      onDownload(done);
      return done;
    },
    openUpdate: async () => { calls.push("install"); return ""; },
    onUpdateDownload: (cb) => { onDownload = cb; return () => {}; },
  };
  return { host, calls, download: (s: UpdateDownloadState) => onDownload(s) };
}

async function withDom(element: React.ReactNode, run: (ui: { text: () => string; click: (label: string) => Promise<void> }) => Promise<void>) {
  const w = new JSDOM("<body><div id='mount'></div></body>", { url: "http://test.invalid", pretendToBeVisual: true }).window;
  const globals = Object.entries({ window: w, document: w.document, HTMLElement: w.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
  const originals = new Map(globals.map(([key]) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client");
  const mount = w.document.querySelector("#mount");
  const root = createRoot(mount);
  try {
    await act(async () => root.render(element));
    await run({
      text: () => mount.textContent,
      click: async (label) => {
        const button = [...mount.querySelectorAll("button")].find((b) => b.textContent === label);
        if (!button) throw new Error(`no "${label}" button in: ${mount.textContent}`);
        await act(async () => button.click());
      },
    });
  } finally {
    await act(async () => root.unmount());
    for (const [key, value] of originals) {
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    }
    w.close();
  }
}

test("a signed-out user can check for, download and install a new version", async () => {
  const { host, calls } = fakeHost(newer);
  await withDom(<UpdateNotice host={host} />, async ({ text, click }) => {
    await click("Check for updates");
    expect(text()).toContain("Version 0.4.78");
    await click("Update 0.4.80");
    await click("Restart to update");
    expect(calls).toEqual(["check", "download", "install"]);
  });
});

test("says so when the running version is the latest", async () => {
  await withDom(<UpdateNotice host={fakeHost(current).host} />, async ({ text, click }) => {
    expect(text()).not.toContain("latest version");
    await click("Check for updates");
    expect(text()).toContain("You have the latest version.");
  });
});

test("a failed check or download still leads to the download page", async () => {
  const offline = fakeHost({ ...current, error: "HTTP 500" });
  await withDom(<UpdateNotice host={offline.host} />, async ({ text, click }) => {
    await click("Check for updates");
    expect(text()).toContain("Could not check for updates.");
    await click("Download page");
    expect(offline.calls).toEqual(["check", "https://fabplane.com/download"]);
  });
  const broken = fakeHost(newer);
  await withDom(<UpdateNotice host={broken.host} />, async ({ text, click }) => {
    await click("Check for updates");
    expect(text()).not.toContain("Download page");
    await act(async () => broken.download({ state: "error", version: "0.4.80", message: "bad signature" }));
    await click("Download page");
    expect(broken.calls).toEqual(["check", "https://fabplane.com/download"]);
  });
});

test("a crashed core offers updates without a core connection", async () => {
  await withDom(<CoreStatusScreen status={{ state: "crashed" }} host={fakeHost(newer).host} />, async ({ text, click }) => {
    await click("Check for updates");
    expect(text()).toContain("Update 0.4.80");
  });
});

test("a host that does not check for updates shows nothing", async () => {
  await withDom(<UpdateNotice host={nullHost} />, async ({ text }) => expect(text()).toBe(""));
});
