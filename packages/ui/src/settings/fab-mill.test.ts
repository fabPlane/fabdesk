import { describe, expect, test } from "bun:test";
import type { FabMillInstalled, FabMillState } from "@fabdesk/protocol";
import { actionLabel, fabMillView, formatBytes, targetLabel } from "./fab-mill";

const installed: FabMillInstalled = {
  version: "0.1.0",
  tag: "v0.1.0",
  commit: "f02fd97be1ddb4818a620aec1a589cf081c6952c",
  target: "darwin-arm64",
  entry: "fab-mill",
  archiveSha256: "a".repeat(64),
  entrySha256: "b".repeat(64),
  installedAt: "2026-12-18T12:00:00.000Z",
};

describe("fabMillView", () => {
  test("not installed offers Install from GitHub", () => {
    const view = fabMillView({ status: "not_installed" });
    expect(view.actions).toEqual(["install"]);
    expect(actionLabel(view.actions[0]!)).toBe("Install from GitHub");
    expect(view.busy).toBe(false);
  });

  test("downloading shows determinate progress and no actions", () => {
    const view = fabMillView({ status: "downloading", progress: { received: 5 * 1024 * 1024, total: 20 * 1024 * 1024 } });
    expect(view.busy).toBe(true);
    expect(view.actions).toEqual([]);
    expect(view.progress).toEqual({ fraction: 0.25, text: "5.0 MiB of 20.0 MiB · 25%" });
  });

  test("checking, verifying and starting are indeterminate", () => {
    for (const status of ["checking", "verifying", "starting"] as const) {
      const view = fabMillView({ status });
      expect(view.busy).toBe(true);
      expect(view.progress?.fraction).toBeNull();
    }
  });

  test("installed offers Launch, update and Uninstall; running offers Open and Stop", () => {
    expect(fabMillView({ status: "installed", installed }).actions).toEqual(["launch", "reinstall", "uninstall"]);
    const running: FabMillState = { status: "running", installed, running: { url: "http://127.0.0.1:1", bridgeUrl: "http://127.0.0.1:1/bridge", port: 1, version: "0.1.0" } };
    expect(fabMillView(running).actions).toEqual(["open", "stop"]);
  });

  test("an error keeps what is still possible", () => {
    expect(fabMillView({ status: "error", message: "x" }).actions).toEqual(["install"]);
    expect(fabMillView({ status: "error", installed, message: "x" }).actions).toEqual(["launch", "reinstall", "uninstall"]);
    expect(fabMillView({ status: "error", message: "x" }).tone).toBe("danger");
  });

  test("labels", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(40_088_537)).toBe("38.2 MiB");
    expect(targetLabel("darwin-arm64")).toBe("macOS ARM64");
    expect(targetLabel("linux-x64")).toBe("Linux x64");
    expect(targetLabel("portable")).toBe("Portable (runs with Bun)");
  });
});
