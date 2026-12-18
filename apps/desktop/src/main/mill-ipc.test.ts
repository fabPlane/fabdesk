import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FAB_MILL_CHANNELS } from "@fabdesk/protocol";

test("the sandboxed preload's fab_mill channel literals match the protocol", () => {
  const preload = readFileSync(join(import.meta.dir, "../preload/index.ts"), "utf8");
  for (const [key, channel] of Object.entries(FAB_MILL_CHANNELS))
    expect(preload).toContain(`${key}: "${channel}"`);
});

test("fab_mill IPC handlers take no renderer arguments", () => {
  const ipc = readFileSync(join(import.meta.dir, "ipc.ts"), "utf8");
  const block = ipc.slice(ipc.indexOf("export function registerFabMillIpc"));
  for (const key of ["state", "install", "uninstall", "start", "stop"])
    expect(block).toMatch(new RegExp(`FAB_MILL_CHANNELS\\.${key}, \\(\\) =>`));
});
