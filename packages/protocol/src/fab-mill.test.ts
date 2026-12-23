import { expect, test } from "bun:test";
import { FAB_MILL_CHANNELS, FabMillState } from "./fab-mill";

test("FabMillState accepts every status the desktop reports and rejects bad checksums", () => {
  const installed = {
    version: "0.1.0",
    tag: "v0.1.0",
    commit: "f02fd97be1ddb4818a620aec1a589cf081c6952c",
    target: "portable",
    entry: "fab-mill.js",
    archiveSha256: "a".repeat(64),
    entrySha256: "b".repeat(64),
    installedAt: "2026-12-18T12:00:00.000Z",
  };
  expect(FabMillState.parse({ status: "not_installed" }).status).toBe("not_installed");
  expect(FabMillState.parse({ status: "downloading", progress: { received: 1, total: 2 } }).progress?.total).toBe(2);
  expect(
    FabMillState.parse({ status: "running", installed, running: { url: "http://127.0.0.1:1", bridgeUrl: "http://127.0.0.1:1/bridge", port: 1, version: "0.1.0" } }).running?.port,
  ).toBe(1);
  expect(() => FabMillState.parse({ status: "installed", installed: { ...installed, entrySha256: "nope" } })).toThrow();
  expect(() => FabMillState.parse({ status: "launching" })).toThrow();
});

test("channels are namespaced and unique", () => {
  const values = Object.values(FAB_MILL_CHANNELS);
  expect(new Set(values).size).toBe(values.length);
  for (const channel of values) expect(channel.startsWith("fabdesk:fab-mill-")).toBe(true);
});
