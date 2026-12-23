// Bundle names follow fab_pcb. npm identifies Windows as win32.
export const host = (process.platform === "win32" ? "windows" : process.platform) + "-" + process.arch;
const targets = {
  "linux-x64": { label: "Linux x64", os: "linux", cpu: "x64" },
  "darwin-arm64": { label: "macOS Apple Silicon", os: "darwin", cpu: "arm64" },
  "windows-x64": { label: "Windows x64", os: "win32", cpu: "x64" },
};

export function platform(target) {
  if (!Object.hasOwn(targets, target)) throw Error("Unsupported MCP target: " + target);
  const windows = target === "windows-x64";
  return {
    ...targets[target], target,
    core: windows ? "fabdesk-core.exe" : "fabdesk-core",
    cli: windows ? "kicad/bin/kicad-cli.exe" : "kicad/kicad-cli",
    java: windows ? "freerouting/jre/bin/java.exe" : "freerouting/jre/bin/java",
    stock: target === "darwin-arm64" ? "kicad/KiCad.app/Contents/SharedSupport" : "kicad/share/kicad",
  };
}

export const supportedTargets = Object.keys(targets);
