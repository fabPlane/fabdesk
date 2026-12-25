// Names follow the Desktop build target and PCB bundle.
export const host = (process.platform === "win32" ? "windows" : process.platform) + "-" + process.arch;

export function platform(target) {
  const windows = target === "windows-x64";
  return {
    core: windows ? "fabdesk-core.exe" : "fabdesk-core",
    cli: windows ? "kicad/bin/kicad-cli.exe" : "kicad/kicad-cli",
    java: windows ? "freerouting/jre/bin/java.exe" : "freerouting/jre/bin/java",
  };
}
