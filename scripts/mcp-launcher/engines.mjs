// Stage just the redistributable engineering tools. The MCP core runs the
// bridge itself. Never copy the Desktop bridge, private modules or Git metadata.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";

export function stageEngines(stage, source) {
  const root = realpathSync(source);
  const manifest = JSON.parse(readFileSync(join(root, "bundle.json"), "utf8"));
  const fr = manifest.freerouting;
  if (manifest.format !== 1 || manifest.target !== "linux-x64" ||
      !/^\d+\.\d+\.\d+$/.test(fr?.version) ||
      fr.jar !== `freerouting/freerouting-${fr.version}.jar` ||
      fr.java !== "freerouting/jre/bin/java") throw Error("Expected a Linux x64 PCB bundle with Freerouting and Java");
  const hash = createHash("sha256").update(readFileSync(join(root, fr.jar))).digest("hex");
  if (hash !== fr.jarSha256) throw Error("Freerouting JAR checksum mismatch");
  const out = join(stage, "engines");
  for (const dir of ["kicad", "libraries/footprints", "libraries/symbols", "freerouting/licenses", "freerouting/jre", fr.jar]) {
    cpSync(join(root, dir), join(out, dir), {
      recursive: true,
      // npm omits symlinks. Materialize the JRE's shared license files.
      dereference: true,
      filter(path) {
        const name = basename(path);
        if (name.startsWith(".") || name.endsWith(".map")) return false;
        if (!realpathSync(path).startsWith(root + sep)) throw Error(`External link in engine bundle: ${path}`);
        return true;
      },
    });
  }
  const commit = readFileSync(join(out, "kicad/KICAD_COMMIT"), "utf8").trim();
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error("Missing KiCad build identity");
  if (!existsSync(join(out, "kicad/licenses/LICENSE"))) {
    cpSync(resolve("third-party/kicad", commit), join(out, "kicad/licenses"), { recursive: true });
  }
  for (const file of ["kicad/licenses/LICENSE", "libraries/footprints/LICENSE.md", "libraries/symbols/LICENSE.md",
    "libraries/footprints/Resistor_SMD.pretty/R_0603_1608Metric.kicad_mod", "libraries/symbols/Device.kicad_sym",
    "freerouting/licenses/NOTICE.txt", "kicad/share/kicad/schemas/api.v1.schema.json"]) {
    if (!existsSync(join(out, file))) throw Error(`Missing required engine file: ${file}`);
  }
  const cli = join(out, "kicad/kicad-cli");
  execFileSync(cli, ["api-server", "--help"]);
  // Generate blank documents with this exact KiCad build. A hand-written
  // legacy PCB can force a lossy downgrade on the very first outline edit.
  const pcb = join(out, "blank.kicad_pcb");
  const sch = join(out, "blank.kicad_sch");
  writeFileSync(pcb, '(kicad_pcb (version 20241229) (generator "pcbnew") (general (thickness 1.6)) (paper "A4"))');
  writeFileSync(sch, `(kicad_sch (version 20250114) (generator "eeschema")
    (uuid "11111111-1111-4111-8111-111111111111") (paper "A4") (lib_symbols)
    (sheet_instances (path "/" (page "1"))))`);
  execFileSync(cli, ["pcb", "upgrade", pcb]);
  execFileSync(cli, ["sch", "upgrade", sch]);
  rmSync(join(out, "blank.kicad_prl"), { force: true });
  execFileSync(join(out, fr.java), ["-version"], { stdio: "pipe" });
  writeFileSync(join(out, "versions.json"), JSON.stringify({ kicadCommit: commit, freerouting: fr.version }));
}
