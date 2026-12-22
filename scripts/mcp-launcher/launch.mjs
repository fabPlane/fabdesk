#!/usr/bin/env node
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const runtime = fileURLToPath(new URL("./fabdesk-core", import.meta.url));
const expected = readFileSync(new URL("./runtime.sha256", import.meta.url), "utf8").trim();
const hash = createHash("sha256");
for await (const chunk of createReadStream(runtime)) hash.update(chunk);
if (hash.digest("hex") !== expected) {
  console.error("fabPlane runtime checksum mismatch. Reinstall the MCP package.");
  process.exit(1);
}
const child = spawn(runtime, ["mcp", ...process.argv.slice(2)], { stdio: "inherit" });
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => child.kill(signal));
}
child.once("error", error => {
  console.error("Unable to start fabPlane MCP:", error.message);
  process.exitCode = 1;
});
child.once("exit", (code, signal) => {
  process.exitCode = code ?? ({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal] ?? 1);
});
