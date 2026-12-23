// Build an unpublished Linux x64 candidate directly from this checkout.
import { stageEngines } from "./engines.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

if (process.platform !== "linux" || process.arch !== "x64") throw Error("Only Linux x64 has been exercised");
const lite = process.argv.includes("--lite");
const out = resolve(process.argv.slice(2).find(arg => arg !== "--lite") ?? "dist/mcp");
const stage = mkdtempSync(join(tmpdir(), "fabplane-npm-"));
try {
  mkdirSync(out, { recursive: true });
  const revision = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { encoding: "utf8" }).trim();
  const runtime = join(stage, "fabdesk-core");
  // cbor-x has a JS implementation. Its optional native addon embeds the build directory.
  execFileSync("bun", ["build", "--compile", "--minify", "--target=bun-linux-x64",
    "--external", "cbor-extract", "--define", 'process.env.CBOR_NATIVE_ACCELERATION_DISABLED="true"',
    "--define", 'FABDESK_CHANNEL="public"', "--define", 'process.env.FABDESK_CHANNEL="public"',
    "--define", "FABDESK_COMPILED=true", "--define", "FABDESK_BUILD_COMMIT=" + JSON.stringify(revision),
    "apps/core/src/main.ts", "--outfile", runtime], { stdio: "inherit" });
  if (readFileSync(runtime).includes(Buffer.from(process.cwd()))) throw Error("Build directory embedded in runtime");
  execFileSync("bun", ["build", "--target=node", "apps/core/src/project-mcp.ts",
    "--outfile", join(stage, "project-mcp.mjs")], { stdio: "inherit" });
  execFileSync("bun", ["build", "--target=node", "--minify", "scripts/mcp-launcher/check-project.mjs",
    "--outfile", join(stage, "check-project.mjs")], { stdio: "inherit" });
  copyFileSync(new URL("./launch.mjs", import.meta.url), join(stage, "launch.mjs"));
  copyFileSync(new URL("./README.md", import.meta.url), join(stage, "README.md"));
  copyFileSync("LICENSE", join(stage, "LICENSE"));
  copyFileSync("apps/core/test/fixtures/reference-offline-board.kicad_pcb", join(stage, "example.kicad_pcb"));
  chmodSync(join(stage, "launch.mjs"), 0o755);
  writeFileSync(join(stage, "runtime.sha256"), createHash("sha256").update(readFileSync(runtime)).digest("hex") + "\n");
  if (!lite) stageEngines(stage, process.env.FABPLANE_PCB_DIR || "dist/pcb/linux-x64");
  const version = "0.0.0-rc." + revision + (lite ? ".lite" : "");
  const mcpName = "io.github.fabPlane/fabplane";
  writeFileSync(join(stage, "package.json"), JSON.stringify({
    name: "@fabplane/mcp", version, mcpName, private: true,
    bin: { "fabplane-mcp": "launch.mjs" }, engines: { node: ">=22" },
    os: ["linux"], cpu: ["x64"], files: ["example.kicad_pcb", "launch.mjs", "project-mcp.mjs", "check-project.mjs", "fabdesk-core", "runtime.sha256", ...(lite ? [] : ["engines"])],
  }, null, 2));
  // Staged separately. Namespace and publishing rights must be confirmed before submission.
  writeFileSync(join(out, "server.json"), JSON.stringify({
    $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
    name: mcpName, version,
    description: lite ? "Inspect saved KiCad boards and extract a local parts inventory on Linux x64."
      : "Inspect, edit, check and route KiCad boards locally on Linux x64.",
    packages: [{ registryType: "npm", identifier: "@fabplane/mcp", version, transport: { type: "stdio" } }],
  }, null, 2));
  execFileSync("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", out], { cwd: stage, stdio: "inherit" });
  if (!lite) {
    const archive = `fabplane-mcp-${version}.tgz`;
    const digest = createHash("sha256").update(readFileSync(join(out, archive))).digest("hex");
    const instructions = readFileSync(new URL("./INSTALL.template.md", import.meta.url), "utf8")
      .replace("@ARCHIVE@", archive).replace("@VERSION@", version).replace("@SHA256@", digest);
    writeFileSync(join(out, "INSTALL.md"), instructions);
  }
} finally {
  rmSync(stage, { recursive: true, force: true });
}
