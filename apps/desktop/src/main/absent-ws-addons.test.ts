import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "absent-ws-addons-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const desktop = resolve(import.meta.dir, "../..");
const pluginSource = readFileSync(resolve(desktop, "scripts/absent-ws-addons.ts"), "utf8");
writeFileSync(join(dir, "plugin.mjs"), new Bun.Transpiler({ loader: "ts" }).transformSync(pluginSource));

function node(args: string[], nodeEnv: string) {
  const run = Bun.spawnSync(["node", ...args], { cwd: desktop, env: { ...process.env, NODE_ENV: nodeEnv }, stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, output: run.stdout.toString() + run.stderr.toString() };
}

// Both steps run in Node, as electron-vite and Electron do: Bun has its own ws, which would leave the
// npm one out of the bundle. Vite picks its missing-peer stub from NODE_ENV.
for (const nodeEnv of ["development", "production"]) {
  test(`the printer code loads from a ${nodeEnv} main bundle without ws's native addons`, () => {
    const outDir = join(dir, nodeEnv);
    const script = join(dir, `build-${nodeEnv}.mjs`);
    const options = {
      configFile: false,
      root: desktop,
      mode: nodeEnv,
      logLevel: "error",
      ssr: { noExternal: true },
      build: { ssr: join(import.meta.dir, "bambu-printer.ts"), outDir, minify: false, rollupOptions: { output: { entryFileNames: "main.mjs" } } },
    };
    writeFileSync(
      script,
      `import { build } from ${JSON.stringify(pathToFileURL(Bun.resolveSync("vite", desktop)).href)};
import { absentWsAddonsPlugin } from "./plugin.mjs";
await build({ ...${JSON.stringify(options)}, plugins: [absentWsAddonsPlugin()] });
`,
    );
    const built = node([script], nodeEnv);
    expect(built.code, built.output).toBe(0);
    const bundle = join(outDir, "main.mjs");
    expect(readFileSync(bundle, "utf8").includes("bufferutil is not bundled")).toBe(true);
    const loaded = node([bundle], nodeEnv);
    expect(loaded.code, loaded.output).toBe(0);
  }, 60_000);
}
