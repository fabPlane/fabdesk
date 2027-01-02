#!/usr/bin/env bun
/**
 * Rejects broken installers before they are uploaded. Beyond checksums, each package is opened and
 * the app inside is exercised: the DMG is mounted and its bundle signature checked, the bundled
 * `fabdesk-core` binary is executed (`version`), zips/AppImages/debs are extracted, Windows
 * installers are tested as archives. Exit code 1 on any failure; writes SHA256SUMS-<target>.txt.
 *
 *   bun run scripts/verify-installers.ts release-out --target bun-darwin-arm64
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveCadBackend } from "../apps/desktop/src/main/cad-supervisor";
import { resolvePcbBackend } from "../apps/desktop/src/main/pcb-supervisor";

const dir = process.argv[2] ?? "release-out";
const target = process.argv[process.argv.indexOf("--target") + 1] ?? "";
/** Arch the installers were built for (from --target bun-<os>-<arch>); "" when unknown. */
const targetArch = /-(arm64|x64)$/.exec(target)?.[1] ?? "";
const hostArch = process.arch === "arm64" ? "arm64" : "x64";
const failures: string[] = [];
const fail = (msg: string) => {
  console.error(`::error::${msg}`);
  failures.push(msg);
};

function run(
  cmd: string[],
  opts: { cwd?: string; allowFail?: boolean } = {},
): { ok: boolean; out: string } {
  const p = Bun.spawnSync(cmd, { cwd: opts.cwd, windowsHide: true, stdout: "pipe", stderr: "pipe" });
  const out = `${new TextDecoder().decode(p.stdout)}${new TextDecoder().decode(p.stderr)}`;
  if (p.exitCode !== 0 && !opts.allowFail)
    console.error(out.trim().split("\n").slice(-8).join("\n"));
  return { ok: p.exitCode === 0, out };
}

function checkCore(bin: string, label: string): void {
  if (!existsSync(bin)) return fail(`${label}: bundled core missing at ${bin}`);
  if (targetArch && targetArch !== hostArch) {
    // Foreign-arch binary (the x64 build verified on an arm64 macOS 14 runner): Rosetta there lacks
    // AVX2, so Bun binaries crash. Check the slice is right and leave execution to the VM tests.
    const archs =
      process.platform === "darwin"
        ? run(["lipo", "-archs", bin], { allowFail: true }).out.trim()
        : run(["file", bin], { allowFail: true }).out;
    const want = targetArch === "x64" ? /x86_64|x86-64/ : /arm64|aarch64/;
    if (!want.test(archs))
      fail(`${label}: core is not a ${targetArch} binary (${archs.trim().slice(0, 80)})`);
    else console.log(`${label}: core is ${targetArch} (not executed on a ${hostArch} host)`);
    return;
  }
  const help = run([bin, "mcp-cli", "--help"]);
  if (!help.ok || !help.out.includes("fabplane-mcp doctor"))
    fail(`${label}: native MCP entry point missing`);
  const r = run([bin, "version"]);
  if (!r.ok || !/\d+\.\d+\.\d+/.test(r.out))
    fail(`${label}: fabdesk-core version failed: ${r.out.trim().slice(0, 200)}`);
  else console.log(`${label}: core ${r.out.trim().split("\n")[0]}`);
}

/** Exercise the same manifest/path resolution that runs during packaged desktop startup. */
function checkPcbBundle(resourcesDir: string, label: string): void {
  try {
    const backend = resolvePcbBackend({ packaged: true, resourcesPath: resourcesDir, env: {} });
    if (!backend)
      return fail(`${label}: bundled PCB manifest missing under ${join(resourcesDir, "pcb")}`);
    const manifest = JSON.parse(readFileSync(join(resourcesDir, "pcb", "bundle.json"), "utf8"));
    if (!manifest.freerouting?.jar || !manifest.freerouting?.java ||
        !existsSync(backend.env.FREEROUTING_JAR!) || !existsSync(backend.env.FP_PCB_JAVA!))
      return fail(`${label}: backend does not contain Freerouting jar and Java`);
    console.log(`${label}: PCB bundle ${backend.command}`);
  } catch (error) {
    fail(
      `${label}: bundled PCB manifest is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Require a real engine, then smoke FCStd/STEP and bridge authentication on native hosts. */
function checkCadBundle(resourcesDir: string, label: string): void {
  if (!existsSync(join(resourcesDir, "cad"))) {
    console.log(`${label}: CAD is optional; runtime downloads separately with consent`);
    return;
  }
  try {
    const backend = resolveCadBackend({ packaged: true, resourcesPath: resourcesDir, env: {} });
    if (!backend) throw new Error("native CAD bundle missing");
    if (targetArch && targetArch !== hostArch) {
      console.log(
        `${label}: foreign-arch CAD bundle resolved; execution requires its native runner`,
      );
      return;
    }
    const result = run([
      process.execPath,
      resolve(import.meta.dir, "smoke-cad-bundle.ts"),
      join(resourcesDir, "cad/bundle.json"),
    ]);
    if (!result.ok) throw new Error(result.out.trim().slice(-1500));
    console.log(`${label}: native CAD smoke ${result.out.trim().split("\n").at(-1)}`);
  } catch (error) {
    fail(
      `${label}: native CAD package failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Soft-warn (or fail when FABDESK_REQUIRE_BUNDLED_KICAD=1) if the packaged KiCad tree is missing. */
function checkBundledKicad(resourcesDir: string, label: string): void {
  const root = join(resourcesDir, "pcb", "kicad");
  if (existsSync(join(resourcesDir, "kicad"))) return fail(`${label}: duplicate or legacy KiCad runtime outside pcb/`);
  const candidates =
    process.platform === "darwin"
      ? [
          join(root, "KiCad.app", "Contents", "MacOS", "kicad-cli"),
          join(root, "kicad-cli"),
          join(root, "kicad-cli", "kicad-cli"),
        ]
      : process.platform === "win32"
        ? [
            join(root, "bin", "kicad-cli.exe"),
            join(root, "kicad-cli", "bin", "kicad-cli.exe"),
            join(root, "kicad-cli.exe"),
          ]
        : [
            join(root, "kicad-cli"),
            join(root, "kicad-cli", "kicad-cli"),
            join(root, "bin", "kicad-cli"),
          ];
  // Must be a file: nightly archives use a top-level `kicad-cli/` directory of the same name.
  const hit = candidates.find((p) => {
    try {
      return existsSync(p) && statSync(p).isFile();
    } catch {
      return false;
    }
  });
  if (hit) {
    console.log(`${label}: bundled KiCad at ${hit}`);
    return;
  }
  const msg = `${label}: bundled KiCad missing under ${root} (stage with scripts/stage-kicad-bundle.ts)`;
  if (process.env["FABDESK_REQUIRE_BUNDLED_KICAD"] === "1") fail(msg);
  else console.warn(`::warning::${msg}`);
}

/** Serialize stapler's shared system-service calls between the two isolated Mac workers. */
function validateStapledTicket(app: string): { ok: boolean; out: string } {
  const lock = process.argv.includes("--verify-one") ? process.env.FABDESK_VERIFY_STAPLER_LOCK : undefined;
  if (!lock) return run(["xcrun", "stapler", "validate", app], { allowFail: true });
  const deadline = Date.now() + 120_000;
  while (true) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() >= deadline) throw error;
      Bun.sleepSync(100);
    }
  }
  try {
    return run(["xcrun", "stapler", "validate", app], { allowFail: true });
  } finally {
    rmdirSync(lock);
  }
}

function checkMacApp(app: string, label: string): void {
  if (!existsSync(join(app, "Contents", "Info.plist")))
    return fail(`${label}: no app bundle at ${app}`);
  const sig = run(["codesign", "--verify", "--deep", "--strict", app]);
  if (!sig.ok) fail(`${label}: codesign verify failed`);
  if (process.env["APPLE_ID"]) {
    // Signing secrets were present, so the release must be Developer ID signed and notarized (stapled).
    const info = run(["codesign", "-dv", "--verbose=2", app], { allowFail: true }).out;
    if (!/Authority=Developer ID Application/.test(info))
      fail(`${label}: not signed with a Developer ID Application certificate`);
    const st = validateStapledTicket(app);
    if (!st.ok)
      fail(`${label}: notarization ticket not stapled (${st.out.trim().split("\n").slice(-6).join("\n")})`);
    else console.log(`${label}: Developer ID signed, notarization ticket stapled`);
  }
  // Squirrel.Mac cannot strip quarantine from a read-only file, so one such file in the bundle
  // makes every in-place update fail (after-pack.cjs makes them writable).
  const readOnly = run(["find", app, "!", "-type", "l", "!", "-perm", "-u+w"], { allowFail: true })
    .out.split("\n")
    .filter((line) => line.startsWith(app));
  if (readOnly.length > 0)
    fail(`${label}: ${readOnly.length} bundle entries are not owner-writable, in-place updates would fail (first: ${readOnly[0]})`);
  const resources = join(app, "Contents", "Resources");
  checkCore(join(resources, "core", "fabdesk-core"), label);
  checkBundledKicad(resources, label);
  checkPcbBundle(resources, label);
  checkCadBundle(resources, label);
  if (!run(["codesign", "--verify", "--deep", "--strict", app]).ok)
    fail(`${label}: native CAD execution modified sealed app resources`);
}

function verifyDmg(file: string): void {
  const v = run(["hdiutil", "verify", file]);
  if (!v.ok) return fail(`${file}: hdiutil verify failed (image corrupt)`);
  const mnt = mkdtempSync(join(tmpdir(), "fabdesk-dmg-"));
  const a = run(["hdiutil", "attach", "-nobrowse", "-readonly", "-mountpoint", mnt, file]);
  if (!a.ok) return fail(`${file}: hdiutil attach failed`);
  try {
    const app = readdirSync(mnt).find((n) => n.endsWith(".app"));
    if (!app) fail(`${file}: no .app inside the image`);
    else checkMacApp(join(mnt, app), file);
  } finally {
    run(["hdiutil", "detach", "-quiet", mnt], { allowFail: true });
  }
}

function verifyZip(file: string): void {
  const t = run(["unzip", "-tq", file]);
  if (!t.ok) return fail(`${file}: zip test failed`);
  if (process.platform !== "darwin") return;
  const out = mkdtempSync(join(tmpdir(), "fabdesk-zip-"));
  try {
    const x = run(["ditto", "-x", "-k", file, out]);
    if (!x.ok) return fail(`${file}: extract failed`);
    const app = readdirSync(out).find((n) => n.endsWith(".app"));
    if (!app) fail(`${file}: no .app inside the zip`);
    else checkMacApp(join(out, app), file);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function verifyAppImage(file: string): void {
  const out = mkdtempSync(join(tmpdir(), "fabdesk-appimage-"));
  const abs = resolve(file);
  try {
    const x = run([
      "bash",
      "-c",
      `chmod +x "${abs}" && cd "${out}" && "${abs}" --appimage-extract >/dev/null`,
    ]);
    if (!x.ok) return fail(`${file}: --appimage-extract failed`);
    const resources = join(out, "squashfs-root", "resources");
    checkCore(join(resources, "core", "fabdesk-core"), file);
    checkBundledKicad(resources, file);
    checkPcbBundle(resources, file);
    checkCadBundle(resources, file);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function verifyDeb(file: string): void {
  const out = mkdtempSync(join(tmpdir(), "fabdesk-deb-"));
  try {
    const x = run(["dpkg-deb", "-x", file, out]);
    if (!x.ok) return fail(`${file}: dpkg-deb extract failed`);
    const core = run([
      "bash",
      "-c",
      `find "${out}" -path '*/resources/core/fabdesk-core' | head -1`,
    ]).out.trim();
    if (!core) fail(`${file}: bundled core missing`);
    else {
      checkCore(core, file);
      const resources = resolve(core, "..", "..");
      checkBundledKicad(resources, file);
      checkPcbBundle(resources, file);
      checkCadBundle(resources, file);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function windowsPreloadError(contents: string): string | null {
  const source = readFileSync(join(import.meta.dir, "../apps/desktop/scripts/fabdesk-hide-pcb-console.cjs"), "utf8");
  return contents.replaceAll("\r\n", "\n") === source.replaceAll("\r\n", "\n")
    ? null : "bundled Windows PCB console preload differs from the FabDesk build";
}

/** Flat installers can wrap resources in another directory. Require the preload beside that app's core. */
function flatWindowsPayloadError(archive: string): string | null {
  const listing = run(["7z", "l", "-slt", "-ba", archive, "-ir!fabdesk-core.exe", "-ir!fabdesk-hide-pcb-console.cjs", "-ir!fabplane-mcp.cmd", "-ir!mcp-path.ps1"]);
  if (!listing.ok) return "could not list the Windows payload";
  const files = new Map<string, string>();
  for (const entry of listing.out.split(/\r?\n\r?\n/)) {
    const path = /^Path = (.+)$/m.exec(entry)?.[1];
    if (path && /^Size = [1-9]\d*$/m.test(entry)) files.set(path.replaceAll("\\", "/").toLowerCase(), path);
  }
  const core = [...files.keys()].find(path => /(?:^|\/)resources\/core\/fabdesk-core\.exe$/.test(path));
  if (!core) return "bundled core missing from installer";
  const preload = files.get(core.replace(/core\/fabdesk-core\.exe$/, "pcb/fabdesk-hide-pcb-console.cjs"));
  if (!preload) return "bundled Windows PCB console preload is missing or empty";
  for (const name of ["fabplane-mcp.cmd", "mcp-path.ps1"]) {
    if (!files.has(core.replace(/core\/fabdesk-core\.exe$/, "cli/" + name)))
      return "missing Windows MCP launcher file: " + name;
  }
  const extracted = run(["7z", "x", "-so", "--", archive, preload]);
  return extracted.ok ? windowsPreloadError(extracted.out) : "could not extract the bundled Windows PCB console preload";
}

function verifyExe(file: string): void {
  // NSIS installers are 7-Zip-readable archives; a CRC failure here means a corrupt download later.
  const t = run(["7z", "t", file]);
  if (!t.ok) return fail(`${file}: 7z archive test failed`);
  // electron-builder nests the app in $PLUGINSDIR/app-64.7z; open that to reach the bundled core.
  const listing = run(["7z", "l", file]).out;
  const payload = /(\S*app-(?:64|32)\.7z)\s*$/m.exec(listing)?.[1];
  if (!payload) {
    const error = flatWindowsPayloadError(file);
    if (error) fail(`${file}: ${error}`);
    return;
  }
  const out = mkdtempSync(join(tmpdir(), "fabdesk-exe-"));
  try {
    const x = run(["7z", "e", "-y", `-o${out}`, file, payload]);
    const inner = join(out, "app-64.7z");
    const innerPath = existsSync(inner) ? inner : join(out, "app-32.7z");
    if (!x.ok || !existsSync(innerPath)) return fail(`${file}: could not extract ${payload}`);
    const il = run(["7z", "l", innerPath]).out;
    if (il.replaceAll("\\", "/").includes("resources/kicad/"))
      return fail(`${file}: duplicate KiCad runtime outside pcb/`);
    if (!/resources[\\/]core[\\/]fabdesk-core\.exe/.test(il))
      return fail(`${file}: bundled core missing from ${payload}`);
    for (const name of ["fabplane-mcp.cmd", "mcp-path.ps1"]) {
      if (!il.replaceAll("\\", "/").includes("resources/cli/" + name))
        return fail(`${file}: missing Windows MCP launcher file: ${name}`);
    }
    const c = run(["7z", "e", "-y", `-o${out}`, innerPath, "resources/core/fabdesk-core.exe"]);
    if (!c.ok) return fail(`${file}: could not extract the bundled core`);
    if (process.platform === "win32") checkCore(join(out, "fabdesk-core.exe"), file);
    else console.log(`${file}: core present in ${payload} (not executed on ${process.platform})`);
    const pcb = run(["7z", "x", "-y", `-o${out}`, innerPath, "resources/pcb/*"]);
    if (!pcb.ok) return fail(`${file}: could not extract the bundled PCB backend`);
    const preloadPath = join(out, "resources", "pcb", "fabdesk-hide-pcb-console.cjs");
    const preload = statSync(preloadPath, { throwIfNoEntry: false });
    if (!preload?.isFile() || preload.size === 0)
      return fail(`${file}: bundled Windows PCB console preload is missing or empty`);
    const preloadError = windowsPreloadError(readFileSync(preloadPath, "utf8"));
    if (preloadError) return fail(`${file}: ${preloadError}`);
    checkPcbBundle(join(out, "resources"), file);
    if (/resources[\\/]cad[\\/]/.test(il)) {
      const cad = run(["7z", "x", "-y", `-o${out}`, innerPath, "resources/cad/*"]);
      if (!cad.ok) return fail(`${file}: could not extract the bundled CAD runtime`);
    }
    checkCadBundle(join(out, "resources"), file);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function verifyOne(f: string): string {
  const path = join(dir, f);
  const lower = f.toLowerCase();
  console.log(`\n== ${f} (${statSync(path).size} bytes)`);
  if (lower.endsWith(".dmg")) verifyDmg(path);
  else if (lower.endsWith(".zip")) verifyZip(path);
  else if (lower.endsWith(".appimage")) verifyAppImage(path);
  else if (lower.endsWith(".deb")) verifyDeb(path);
  else if (lower.endsWith(".exe")) verifyExe(path);
  return `${createHash("sha256").update(readFileSync(path)).digest("hex")}  ${f}`;
}

const files = readdirSync(dir)
  .filter((f) => statSync(join(dir, f)).isFile() && !f.startsWith("SHA256SUMS"))
  .sort();
const workerIndex = process.argv.indexOf("--verify-one");
if (workerIndex !== -1) {
  // Internal child mode: verify exactly one enumerated file. Only the parent writes the manifest.
  const file = process.argv[workerIndex + 1];
  if (!file || !files.includes(file)) fail("installer worker received an unknown file");
  else {
    const sum = verifyOne(file);
    if (!failures.length) console.log(`::installer-sha256::${sum}`);
  }
  process.exit(failures.length ? 1 : 0);
}

if (!files.length) fail(`no installers found in ${dir}`);
const sumsPath = join(dir, `SHA256SUMS-${target || process.platform}.txt`);
// Never leave a stale checksum manifest from an earlier invocation on a failed verification.
rmSync(sumsPath, { force: true });

async function verifyInChild(file: string, staplerLock: string): Promise<string | null> {
  const p = Bun.spawn(
    [process.execPath, import.meta.path, dir, "--target", target, "--verify-one", file],
    { stdout: "pipe", stderr: "pipe", windowsHide: true, env: { ...process.env, FABDESK_VERIFY_STAPLER_LOCK: staplerLock } },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  const lines = stdout.trimEnd().split("\n");
  const result = lines.pop() ?? "";
  const prefix = "::installer-sha256::";
  const sum = result.startsWith(prefix) ? result.slice(prefix.length) : null;
  console.log(sum ? lines.join("\n") : stdout);
  if (stderr) console.error(stderr.trimEnd());
  if (code !== 0 || !sum || !/^[a-f0-9]{64}  /.test(sum) || sum.slice(66) !== file) {
    fail(`${file}: installer verification worker failed (exit ${code})`);
    return null;
  }
  return sum;
}

// The two independently mounted/extracted Mac formats can overlap. Other platforms and
// arbitrary collections keep the original serial path; the override is for diagnosis/benchmarking.
const parallelMac =
  process.platform === "darwin" &&
  process.env.FABDESK_VERIFY_MACOS_SERIAL !== "1" &&
  files.length === 2 &&
  files.some((f) => f.toLowerCase().endsWith(".dmg")) &&
  files.some((f) => f.toLowerCase().endsWith(".zip"));
async function verifyMacPair(): Promise<(string | null)[]> {
  const scratch = mkdtempSync(join(tmpdir(), "fabdesk-verify-pair-"));
  try {
    const results = await Promise.allSettled(files.map((file) => verifyInChild(file, join(scratch, "stapler"))));
    return results.map((result, index) => {
      if (result.status === "fulfilled") return result.value;
      fail(`${files[index]}: installer worker could not finish: ${String(result.reason)}`);
      return null;
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
const results = parallelMac ? await verifyMacPair() : files.map(verifyOne);
const sums = results.filter((sum): sum is string => sum !== null);
if (failures.length > 0 || sums.length !== files.length) {
  console.error(`\n${failures.length} installer check(s) failed`);
  process.exit(1);
}
writeFileSync(sumsPath, `${sums.join("\n")}\n`);
console.log(`\n${sums.join("\n")}`);
console.log(`\nall ${files.length} installers verified`);
