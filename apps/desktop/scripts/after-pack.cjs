/**
 * electron-builder afterPack hook.
 * 1. Copy a staged FabPlane KiCad tree into Resources/pcb/kicad
 *    (`apps/desktop/kicad-bundle/<platform>-<arch>/`, produced by `scripts/stage-kicad-bundle.ts`).
 *    Keep one runtime for both Desktop and the PCB backend after checking the API source pin.
 * 2. When no signing identity is configured (public CI without certificates), macOS builds keep the
 *    Electron template's signature, which no longer matches the bundle and is refused on Apple Silicon.
 *    Re-sign ad hoc (identity "-") with our bundle id so the app launches; Gatekeeper still warns because
 *    it is not notarized, and real signing takes over automatically once CSC_LINK is provided.
 * 3. Make every file in the macOS bundle owner-writable. Squirrel.Mac strips the quarantine
 *    attribute from each file of an update, which fails on a read-only one ("Permission denied");
 *    it then gives up after three attempts and the in-place update never applies. The bundled
 *    Java runtime ships its legal notices read-only.
 */
const { execFileSync } = require("node:child_process");
const {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} = require("node:fs");
const { join, relative } = require("node:path");
const { Arch } = require("builder-util");

function platformArch(context) {
  const platform = context.electronPlatformName; // darwin | linux | win32
  const arch = context.arch === Arch.arm64 || context.arch === "arm64" ? "arm64" : "x64";
  if (platform === "darwin")
    return {
      dir: `darwin-${arch}`,
      resources: join(
        context.appOutDir,
        `${context.packager.appInfo.productFilename}.app`,
        "Contents",
        "Resources",
      ),
    };
  if (platform === "win32")
    return { dir: `windows-${arch}`, resources: join(context.appOutDir, "resources") };
  return { dir: `linux-${arch}`, resources: join(context.appOutDir, "resources") };
}

function stageRoot(context) {
  return join(__dirname, "..", "kicad-bundle", platformArch(context).dir);
}

function kicadDestination(context, src, resources) {
  const manifestPath = join(resources, "pcb", "bundle.json");
  // Development packages without a PCB backend retain the standalone layout.
  if (!existsSync(manifestPath)) return join(resources, "kicad");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const mac = context.electronPlatformName === "darwin";
  if (
    manifest.format !== 1 ||
    manifest.target !== platformArch(context).dir ||
    !manifest.kicadCli?.startsWith("kicad/") ||
    !manifest.stockData?.startsWith("kicad/") ||
    (mac && (manifest.kicadCli !== "kicad/kicad-cli" ||
      manifest.stockData !== "kicad/KiCad.app/Contents/SharedSupport"))
  )
    throw new Error("after-pack: unsupported PCB KiCad layout or target");
  const backend = join(resources, "pcb", "kicad");
  const sourceCommit = readFileSync(join(src, "KICAD_COMMIT"), "utf8").trim();
  const apiCommit = readFileSync(join(backend, "KICAD_COMMIT"), "utf8").trim();
  if (!/^[a-f0-9]{40}$/.test(sourceCommit) || sourceCommit !== apiCommit)
    throw new Error(`after-pack: KiCad source ${sourceCommit} does not match PCB API ${apiCommit}`);
  for (const path of [manifest.kicadCli, manifest.stockData]) {
    if (path.includes("..") || !existsSync(join(src, path.slice("kicad/".length))))
      throw new Error(`after-pack: staged KiCad is missing ${path}`);
  }
  if (mac) {
    for (const loader of ["oce", "vrml", "idf"])
      if (!existsSync(join(src, "KiCad.app/Contents/PlugIns/3d", `libs3d_plugin_${loader}.so`)))
        throw new Error(`after-pack: staged KiCad is missing the ${loader} model loader`);
  }
  return backend;
}

function copyBundledKicad(context, src = stageRoot(context)) {
  if (!existsSync(src) || !statSync(src).isDirectory()) {
    const message = `after-pack: no staged KiCad at ${src} (run scripts/stage-kicad-bundle.ts before packaging)`;
    if (process.env.FABDESK_REQUIRE_KICAD_BUNDLE === "true") throw new Error(message);
    console.warn(message);
    return null;
  }
  const entries = readdirSync(src).filter((n) => n !== ".gitkeep" && n !== "README.md");
  if (entries.length === 0) {
    const message = `after-pack: staged KiCad dir ${src} is empty`;
    if (process.env.FABDESK_REQUIRE_KICAD_BUNDLE === "true") throw new Error(message);
    console.warn(message);
    return null;
  }
  const { resources } = platformArch(context);
  const dest = kicadDestination(context, src, resources);
  mkdirSync(resources, { recursive: true });
  rmSync(dest, { recursive: true, force: true });
  cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
  if (dest !== join(resources, "kicad")) rmSync(join(resources, "kicad"), { recursive: true, force: true });
  console.log(`after-pack: bundled KiCad → ${dest}`);
  return dest;
}

function signingBinaries(appPath, root, include) {
  if (!existsSync(root)) return [];
  const binaries = [];
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && include(path))
        binaries.push(relative(appPath, path));
    }
  }
  visit(root);
  return binaries;
}

function jreSigningBinaries(appPath) {
  const root = join(appPath, "Contents", "Resources", "pcb", "freerouting", "jre");
  return signingBinaries(appPath, root, path => path.endsWith(".dylib") || path === join(root, "bin", "java"));
}

/** --deep can preserve an existing Bun signature without applying our JIT entitlements. */
function signAdHocSidecars(appPath, binaries, entitlements, run = execFileSync) {
  for (const binary of binaries) {
    const path = join(appPath, binary);
    if (!existsSync(path) || !statSync(path).isFile()) continue;
    run(
      "codesign",
      ["--force", "--sign", "-", "--entitlements", entitlements, "--options", "runtime", path],
      { stdio: "inherit" },
    );
  }
}

/** Adds owner write to every file and folder under `root` that lacks it; returns how many changed. */
function makeOwnerWritable(root) {
  let changed = 0;
  const visit = (path) => {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return;
    if ((info.mode & 0o200) === 0) {
      chmodSync(path, (info.mode & 0o7777) | 0o200);
      changed += 1;
    }
    if (info.isDirectory()) for (const name of readdirSync(path)) visit(join(path, name));
  };
  visit(root);
  return changed;
}

module.exports = async function afterPack(context) {
  copyBundledKicad(context);

  if (context.electronPlatformName !== "darwin") return;
  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = join(context.appOutDir, appName);
  if (!existsSync(appPath)) {
    console.warn(`after-pack: ${appPath} not found, skipping ad-hoc signing`);
    return;
  }
  // electron-builder needs literal paths for the bundled JRE libraries.
  const madeWritable = makeOwnerWritable(appPath);
  if (madeWritable > 0) console.log(`after-pack: made ${madeWritable} read-only bundle entries owner-writable`);
  const sidecars = jreSigningBinaries(appPath);
  const options = context.packager.platformSpecificBuildOptions;
  options.binaries = [...new Set([...(options.binaries ?? []), ...sidecars])];
  if (process.env.CSC_LINK || process.env.CSC_NAME) return; // real signing will run with this list
  const bundleId = context.packager.appInfo.id ?? "com.tensorfleet.fabdesk";
  const entitlements = join(__dirname, "..", "build", "entitlements.mac.plist");
  console.log(`after-pack: ad-hoc signing ${appName} as ${bundleId}`);
  signAdHocSidecars(appPath, options.binaries, entitlements);
  execFileSync(
    "codesign",
    [
      "--force",
      "--deep",
      "--sign",
      "-",
      "--identifier",
      bundleId,
      "--entitlements",
      entitlements,
      "--options",
      "runtime",
      appPath,
    ],
    { stdio: "inherit" },
  );
  execFileSync("codesign", ["--verify", "--deep", "--strict", appPath], { stdio: "inherit" });
};

module.exports.platformArch = platformArch;
module.exports.copyBundledKicad = copyBundledKicad;
module.exports.jreSigningBinaries = jreSigningBinaries;
module.exports.makeOwnerWritable = makeOwnerWritable;
module.exports.signAdHocSidecars = signAdHocSidecars;
