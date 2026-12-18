import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient } from "@tanstack/react-query";
import type { FabMillBridge, FabMillInstalled, FabMillState } from "@fabdesk/protocol";
import { CoreClient, CoreProvider, nullHost } from "@fabdesk/client-core";
import { AddonsSection, FabMillCard } from "./FabMillSection";

const installed: FabMillInstalled = {
  version: "0.1.0",
  tag: "v0.1.0",
  commit: "f02fd97be1ddb4818a620aec1a589cf081c6952c",
  target: "darwin-arm64",
  entry: "fab-mill",
  archiveSha256: "535420bd04b1f99dbefdb530874d318fe9c0f2c1c872ce0c45b2e9483c1fb785",
  entrySha256: "bd852cccd31c93f269b318b5d4a9a845a028fa7f583bdb74eae56aeff3caabb5",
  installedAt: "2026-12-18T12:00:00.000Z",
};

const bridge: FabMillBridge = {
  getStatus: async () => ({ status: "not_installed" }),
  install: async () => ({ status: "installed", installed }),
  uninstall: async () => ({ status: "not_installed" }),
  start: async () => ({ status: "not_installed" }),
  stop: async () => ({ status: "installed", installed }),
  onState: () => () => {},
};

const render = (state: FabMillState, open = false) =>
  renderToStaticMarkup(<FabMillCard bridge={bridge} initialState={state} initialOpen={open} openExternal={() => {}} />);

const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
const disabledButtons = (html: string) => [...html.matchAll(/<button[^>]*disabled=""[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);

describe("FabMillCard", () => {
  test("not installed: Install from GitHub", () => {
    const html = render({ status: "not_installed" });
    expect(html).toContain("PCB Milling (fab_mill)");
    expect(html).toContain('data-status="not_installed"');
    expect(html).toContain("github.com/fabPlane/fabmill");
    expect(buttons(html)).toEqual(["Install from GitHub"]);
    expect(html).not.toContain("fab-mill-installed");
  });

  test("downloading: progress bar with percentage and no enabled actions", () => {
    const html = render({ status: "downloading", version: "0.1.0", target: "darwin-arm64", progress: { received: 20_044_268, total: 40_088_537 } });
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="50"');
    expect(html).toContain("Release 0.1.0 · macOS ARM64");
    expect(buttons(html)).toEqual([]);
  });

  test("installed: version, verified SHA-256s, Launch / update / Uninstall", () => {
    const html = render({ status: "installed", installed });
    expect(html).toContain("v0.1.0");
    expect(html).toContain("535420bd04b1…");
    expect(html).toContain("bd852cccd31c…");
    expect(html.match(/>verified</g)?.length).toBe(2);
    expect(buttons(html)).toEqual(["Launch", "Check for update", "Uninstall"]);
    expect(disabledButtons(html)).toEqual([]);
  });

  test("running: URLs, Open / Stop, and the embedded GUI when opened", () => {
    const running = { url: "http://127.0.0.1:41234", bridgeUrl: "http://127.0.0.1:41234/bridge", port: 41234, version: "0.1.0" };
    const closed = render({ status: "running", installed, running });
    expect(closed).toContain("http://127.0.0.1:41234/bridge");
    expect(buttons(closed)).toEqual(["Open", "Stop", "Open in browser"]);
    expect(closed).not.toContain("<iframe");
    const open = render({ status: "running", installed, running }, true);
    expect(open).toContain('<iframe title="fab_mill" src="http://127.0.0.1:41234"');
    expect(disabledButtons(open)).toEqual(["Open"]);
    expect(buttons(open)).toContain("Expand");
    expect(buttons(open)).toContain("Hide");
    // One frame only: the expanded dialog is closed until Expand is clicked.
    expect(open.match(/<iframe/g)?.length).toBe(1);
    expect(open).not.toContain("fab-mill-embed-expanded");
  });

  test("error: message is announced", () => {
    const html = render({ status: "error", message: "fab_mill download failed its SHA-256 check; nothing was installed" });
    expect(html).toContain('role="alert"');
    expect(html).toContain("failed its SHA-256 check");
    expect(buttons(html)).toEqual(["Install from GitHub"]);
  });

  test("busy states disable nothing they do not show", () => {
    expect(buttons(render({ status: "starting", installed }))).toEqual([]);
    expect(buttons(render({ status: "uninstalling", installed }))).toEqual([]);
  });
});

test("outside the desktop app the section explains add-ons are desktop-only", () => {
  const client = new CoreClient({ baseUrl: "http://test.invalid", token: "test" });
  const html = renderToStaticMarkup(
    <CoreProvider client={client} host={nullHost} queryClient={new QueryClient()}>
      <AddonsSection />
    </CoreProvider>,
  );
  expect(html).toContain("available in the fabPlane desktop app");
});
