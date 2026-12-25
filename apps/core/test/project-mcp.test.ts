import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeProjectMcp } from "../src/project-mcp";

for (const client of ["both", "claude", "codex", "none"]) {
  test("init writes only selected client files for " + client, async () => {
    const dir = await mkdtemp(join(tmpdir(), "project-mcp-"));
    try {
      writeProjectMcp(dir, "fabplane-mcp", [], client);
      expect(await Bun.file(join(dir, ".mcp.json")).exists()).toBe(["both", "claude"].includes(client));
      expect(await Bun.file(join(dir, ".codex/config.toml")).exists()).toBe(["both", "codex"].includes(client));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}
