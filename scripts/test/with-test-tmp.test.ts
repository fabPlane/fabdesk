import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

test("test subprocesses use a disposable home and temp directory", async () => {
  const child = Bun.spawn([
    process.execPath,
    join(import.meta.dir, "../with-test-tmp.ts"),
    process.execPath,
    "-e",
    'const { homedir, tmpdir } = require("node:os"); console.log(JSON.stringify([homedir(), tmpdir(), process.env.HOME, process.env.USERPROFILE]))',
  ], {
    env: { ...process.env, FABDESK_KEEP_TEST_TMP: "0" },
    stdout: "pipe",
  });
  const output = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  const [home, temp, unixHome, windowsHome] = JSON.parse(output);
  expect([home, unixHome, windowsHome]).toEqual([temp, temp, temp]);
  expect(existsSync(temp)).toBe(false);
});
