// Local loopback smoke test for the generated install.sh / install.ps1 installers.
// Uses a minimal native-shaped kit over 127.0.0.1 and an isolated temp HOME.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { renameSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { host, platform } from "./targets.mjs";

const execFileAsync = promisify(execFile);

async function runAsync(cmd, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { encoding: "utf8", ...options });
    return { status: 0, stdout, stderr };
  } catch (error) {
    return {
      status: typeof error.code === "number" ? error.code : 1,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? "",
    };
  }
}

const work = await realpath(await mkdtemp(join(tmpdir(), "fabplane-installer-smoke-")));
const revision = "abcdef012345";
const version = host === "linux-x64" ? `0.0.0-rc.${revision}` : `0.0.0-rc.${revision}.${host}`;
const kitName = `fabplane-mcp-${version}.tgz`;
const layout = platform(host);

let mode = "ok";
let requests = 0;
let kitBytes;
let onDownload;

// Simulate another installer committing a complete kit during the download.
async function checkConcurrentInstall(root, run) {
  const expected = await readdir(root);
  const winner = join(work, "winner");
  renameSync(root, winner);
  onDownload = () => renameSync(winner, root);
  try {
    await run();
  } finally {
    onDownload = undefined;
  }
  assert.deepEqual(await readdir(root), expected, "no nested staging directory");
  assert.deepEqual(await readdir(dirname(root)), [version], "no leftover stage");
}

const server = createServer((req, res) => {
  if (req.url === "/" + kitName) {
    requests++;
    onDownload?.();
    if (mode === "corrupt") {
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end("corrupt-archive-payload");
    } else {
      res.writeHead(200, { "content-type": "application/gzip", "content-length": kitBytes.length });
      res.end(kitBytes);
    }
  } else {
    res.writeHead(404).end();
  }
});

await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

async function smoke() {
  // 1. Build a minimal native-shaped kit tarball
  const pkg = join(work, "package");
  await mkdir(join(pkg, "engines"), { recursive: true });
  await writeFile(join(pkg, "engines", "versions.json"), JSON.stringify({ freerouting: "0.0.0" }));
  await writeFile(join(pkg, "runtime.sha256"), "0".repeat(64));
  await writeFile(join(pkg, layout.core), "");
  await writeFile(join(pkg, "launch.mjs"), [
    "#!/usr/bin/env node",
    "const args = process.argv.slice(2);",
    "if (args[0] === '--help') {",
    "  console.log('fabplane-mcp stub help');",
    "  process.exit(0);",
    "}",
    "if (args[0] === 'doctor') {",
    "  if (process.env.STUB_DOCTOR_FAIL === '1') {",
    "    console.error('FAIL  kicad — simulated missing library');",
    "    process.exit(1);",
    "  }",
    "  console.log('OK  kicad — stub');",
    "  process.exit(0);",
    "}",
    "if (args[0] === 'init') {",
    "  console.log('INIT ' + args[1]);",
    "  process.exit(0);",
    "}",
    "console.log('STUB ' + args.join(' '));",
  ].join("\n"));

  const kitsDir = join(work, "kits");
  const targetDir = join(kitsDir, host);
  await mkdir(targetDir, { recursive: true });
  const kitPath = join(targetDir, kitName);
  execFileSync("tar", ["-czf", kitPath, "package"], { cwd: work });
  kitBytes = await readFile(kitPath);
  const kitSha = createHash("sha256").update(kitBytes).digest("hex");

  // 2. Run pack-npm.mjs against loopback URL
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const outDir = join(work, "out");
  await execFileAsync(process.execPath, ["scripts/mcp-launcher/pack-npm.mjs", kitsDir, baseUrl, outDir]);

  const outFiles = await readdir(outDir);
  assert(outFiles.some(f => f.endsWith(".tgz")), "expected packed npm tarball");
  const windows = process.platform === "win32";
  assert.equal(outFiles.includes("install.sh"), !windows);
  assert.equal(outFiles.includes("install.ps1"), windows);
  const installer = join(outDir, windows ? "install.ps1" : "install.sh");
  const script = await readFile(installer, "utf8");
  assert(!/@[A-Z0-9_]+@/.test(script), "unreplaced installer placeholder");

  if (windows) {
    const home = join(work, "home");
    await mkdir(home);
    // Force a size failure after a valid digest.
    const probe = script.replace(`$AssetBytesRaw = '${kitBytes.length}'`, "$AssetBytesRaw = '1'");
    assert.notEqual(probe, script);
    await writeFile(installer, probe);
    for (const corrupt of [false, true]) {
      mode = corrupt ? "corrupt" : "ok";
      const command = [
        "function Get-FileHash { throw 'Get-FileHash unavailable' }",
        "iex ([IO.File]::ReadAllText($env:INSTALL_SCRIPT))",
      ].join("; ");
      const result = await runAsync("powershell.exe", ["-NoProfile", "-Command", command], {
        env: { ...process.env, USERPROFILE: home, LOCALAPPDATA: home, INSTALL_SCRIPT: installer, FABPLANE_MCP_SESSION_ONLY: "1" },
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, corrupt ? /archive SHA-256 mismatch/ : /archive size mismatch/);
      assert.deepEqual(await readdir(join(home, ".local/share/fabplane/mcp")), []);
    }
    mode = "ok";
    await writeFile(installer, script);
    const env = { ...process.env, USERPROFILE: home, LOCALAPPDATA: home,
      INSTALL_SCRIPT: installer, FABPLANE_MCP_SESSION_ONLY: "1" };
    const command = [
      "iex ([IO.File]::ReadAllText($env:INSTALL_SCRIPT))",
      "if ((Get-Command fabplane-mcp).Source -ne (Join-Path $env:LOCALAPPDATA 'fabplane\\bin\\fabplane-mcp.cmd')) { throw 'Wrong shim' }",
      "fabplane-mcp init ./my-board",
    ].join("; ");
    // Keep a pre-existing launcher on the developer's PATH out of the test.
    const system = join(env.SystemRoot, "System32");
    env.PATH = [dirname(process.execPath), system, join(system, "WindowsPowerShell/v1.0")].join(";");
    const run = () => execFileAsync("powershell.exe", ["-NoProfile", "-Command", command], { env });
    const ok = await run();
    assert.match(ok.stdout, /OK  kicad/);
    assert.match(ok.stdout, /INIT .+my-board/);
    const root = join(home, ".local/share/fabplane/mcp", version);
    assert.equal(await readFile(join(root, ".archive-sha256"), "utf8"), kitSha);
    await checkConcurrentInstall(root, run);
    env.FABDESK_OFFLINE = "1";
    await run();
    assert.equal(requests, 4);
    console.log("Windows installer checksum, shim, doctor and offline reinstall passed");
    return;
  }

  const installSh = installer;
  // 3. Syntax-check install.sh with sh -n and bash -n
  await execFileAsync("sh", ["-n", installSh]);
  await execFileAsync("bash", ["-n", installSh]);

  const home = join(work, "home");
  await mkdir(home, { recursive: true });
  const cacheDir = join(home, ".local/share/fabplane/mcp");
  const rootDir = join(cacheDir, version);
  const shimPath = join(home, ".local/bin/fabplane-mcp");

  // Keep PATH minimal (without ~/.local/bin) to verify PATH hint
  const baseEnv = {
    HOME: home,
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
  };

  // 4. Fail cleanly on SHA-256 mismatch without leaving partial state
  mode = "corrupt";
  const bad = await runAsync("sh", [installSh], { env: baseEnv });
  assert.notEqual(bad.status, 0, "expected SHA-256 mismatch failure");
  assert.match(bad.stderr, /SHA-256 mismatch/);
  assert.deepEqual(await readdir(cacheDir), [], "no partial state should remain after mismatch");
  assert.equal(requests, 1);

  // 5. End-to-end install succeeds, writes .archive-sha256, creates shim, runs doctor
  mode = "ok";
  const ok = await runAsync("sh", [installSh], { env: baseEnv });
  assert.equal(ok.status, 0, `install.sh failed:\n${ok.stderr}\n${ok.stdout}`);
  assert.equal(requests, 2);
  assert.equal(await readFile(join(rootDir, ".archive-sha256"), "utf8"), kitSha);
  assert.match(ok.stdout, /OK  kicad — stub/);
  assert.match(ok.stdout, /export PATH="\$HOME\/\.local\/bin:\$PATH"/);
  assert.match(ok.stdout, /fabplane-mcp init \.\/my-board/);

  // Verify shim executes --help and init
  const help = (await execFileAsync(shimPath, ["--help"], { env: baseEnv, encoding: "utf8" })).stdout;
  assert.match(help, /fabplane-mcp stub help/);
  const initOut = (await execFileAsync(shimPath, ["init", "./my-board"], { env: baseEnv, encoding: "utf8" })).stdout;
  assert.match(initOut, /INIT \.\/my-board/);

  // 6. Idempotent re-run succeeds without re-downloading
  const rerun = await runAsync("sh", [installSh], { env: baseEnv });
  assert.equal(rerun.status, 0, `idempotent re-run failed:\n${rerun.stderr}`);
  assert.equal(requests, 2, "idempotent re-run must not re-download");

  // 7. Doctor failure prints Linux apt hint (when on Linux) and exits non-zero
  const docFail = await runAsync("sh", [installSh], {
    env: { ...baseEnv, STUB_DOCTOR_FAIL: "1" },
  });
  assert.notEqual(docFail.status, 0, "expected non-zero exit when doctor fails");
  if (process.platform === "linux") {
    assert.match(docFail.stderr, /sudo apt install libwebkit2gtk-4\.1-0/);
  }

  // 8. Verify bootstrap.mjs shares the exact same cache offline without re-downloading
  const bootDir = join(work, "boot");
  await mkdir(bootDir);
  for (const file of ["bootstrap.mjs", "targets.mjs"]) {
    await copyFile(new URL(file, import.meta.url), join(bootDir, file));
  }
  await writeFile(join(bootDir, "assets.json"), JSON.stringify({
    [host]: { version, url: `${baseUrl}/${kitName}`, bytes: kitBytes.length, sha256: kitSha },
  }));
  const bootOut = (await execFileAsync(process.execPath, [join(bootDir, "bootstrap.mjs"), "--help"], {
    env: { ...baseEnv, FABDESK_OFFLINE: "1" },
    encoding: "utf8",
  })).stdout;
  assert.match(bootOut, /fabplane-mcp stub help/);
  assert.equal(requests, 2, "bootstrap.mjs should reuse install.sh cache offline");

  await checkConcurrentInstall(rootDir, () => execFileAsync("sh", [installSh], { env: baseEnv }));

  // 9. Corrupt receipt causes clean failure on re-run
  await writeFile(join(rootDir, ".archive-sha256"), "different");
  const mismatchReceipt = await runAsync("sh", [installSh], { env: baseEnv });
  assert.notEqual(mismatchReceipt.status, 0);
  assert.match(mismatchReceipt.stderr, /different archive already installed/);

  // 10. Missing node fails fast before downloading
  const noNodeHome = join(work, "no-node-home");
  await mkdir(noNodeHome, { recursive: true });
  const noNodeBin = join(work, "no-node-bin");
  await mkdir(noNodeBin, { recursive: true });
  await writeFile(join(noNodeBin, "uname"), "#!/bin/sh\nexec /usr/bin/uname \"$@\"\n", { mode: 0o755 });
  const noNode = await runAsync("/bin/sh", [installSh], {
    env: { HOME: noNodeHome, PATH: noNodeBin },
  });
  assert.notEqual(noNode.status, 0);
  assert.match(noNode.stderr, /Node\.js 22\+ is required/);
  assert.equal(requests, 3, "missing node must fail fast before downloading");

  // 11. Old Node.js (< 22) fails fast before downloading
  const oldNodeBin = join(work, "old-node-bin");
  await mkdir(oldNodeBin, { recursive: true });
  await writeFile(join(oldNodeBin, "uname"), "#!/bin/sh\nexec /usr/bin/uname \"$@\"\n", { mode: 0o755 });
  await writeFile(join(oldNodeBin, "node"), "#!/bin/sh\necho 20.11.0\n", { mode: 0o755 });
  const oldNode = await runAsync("/bin/sh", [installSh], {
    env: { HOME: noNodeHome, PATH: oldNodeBin },
  });
  assert.notEqual(oldNode.status, 0);
  assert.match(oldNode.stderr, /Node\.js 22\+ is required \(found v20\.11\.0\)/);
  assert.equal(requests, 3, "old node must fail fast before downloading");

  console.log("One-line installer smoke tests passed", { host, version, requests });
}

try {
  await smoke();
} finally {
  server.close();
  await rm(work, { recursive: true, force: true, maxRetries: 5 });
}
