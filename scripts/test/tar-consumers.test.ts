import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
for (const consumer of ["node-gyp", "expo"]) {
  test.skipIf(!Bun.which("node") || (consumer === "expo" && !existsSync(join(root, "apps/mobile/node_modules/@expo/cli"))))(
    `installed ${consumer} streams archives with tar8 and rejects corrupt input`,
    async () => {
      const child = Bun.spawn(["node", join(import.meta.dir, "fixtures/tar-consumers.cjs"), consumer], {
        cwd: root, stdout: "pipe", stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect({ code, output: code ? stdout + stderr : "passed" }).toEqual({ code: 0, output: "passed" });
    }, 25_000,
  );
}
