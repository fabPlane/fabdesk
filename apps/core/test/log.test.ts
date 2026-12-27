import { expect, test } from "bun:test";
import { resolve } from "node:path";

const loggerPath = resolve(import.meta.dir, "../src/log.ts");
const importLogger = `import {logger} from ${JSON.stringify(loggerPath)};`;

test("shutdown logging tolerates the real stderr pipe disappearing", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      importLogger +
        'console.log("ready"); await new Promise(r => process.stdin.once("data", r)); ' +
        'await (async function close() { logger.info("shutting down"); await Bun.sleep(20); logger.warn("late shutdown"); console.log("closed"); })();',
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let output = "";
  try {
    while (!output.includes("ready\n")) {
      const result = await reader.read();
      if (result.done) throw new Error("child did not reach the logging barrier");
      output += decoder.decode(result.value, { stream: true });
    }
    // Close the real receiving end before the child starts logging, as happens
    // when the desktop parent disappears before the core's watchdog runs.
    await child.stderr.cancel();
    child.stdin.write("go\n");
    child.stdin.flush();
    child.stdin.end();
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      output += decoder.decode(result.value, { stream: true });
    }
    expect(output).toContain("closed");
    expect(await child.exited).toBe(0);
  } finally {
    reader.releaseLock();
    if (child.exitCode === null) child.kill();
  }
});

test("normal logs remain on stderr; stdout remains clean", async () => {
  const child = Bun.spawn(
    [process.execPath, "-e", importLogger + 'logger.info("test-log", { ok: true });'],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exit).toBe(0);
  expect(out).toBe("");
  expect(err).toContain('info  test-log {"ok":true}');
});

test("unexpected stderr errors are not silently swallowed", async () => {
  const child = Bun.spawn(
    [process.execPath, "-e", importLogger + 'logger.info("start"); process.stderr.emit("error", Object.assign(new Error("unexpected write error"), { code: "EIO" }));'],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [err, exit] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect(exit).not.toBe(0);
  expect(err).toContain("unexpected write error");
});
