import { expect, test } from "bun:test";
import { mkdtemp, writeFile, readFile, rm, chmod } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runTraceMaker } from "../src/routers/tracemaker";
test("TraceMaker receives edit widths while the project's rules survive unchanged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tm-edit-width-"));
  try {
    const rules = '(version 1)\n(rule "existing" (constraint clearance (min .2mm)))\n';
    await writeFile(join(dir, "board.kicad_dru"), rules);
    await writeFile(join(dir, "board.kicad_pcb"), "(kicad_pcb)");
    const binary = join(dir, "fake-tm");
    await writeFile(
      binary,
      `#!${process.execPath}\nconst fs=require('node:fs');const path=require('node:path');const input=process.argv[3];const dir=path.dirname(input);fs.copyFileSync(path.join(dir,'board.kicad_dru'),path.join(dir,'received.dru'));fs.copyFileSync(input,process.argv[5]);\n`,
    );
    await chmod(binary, 0o755);
    await runTraceMaker({
      binary,
      snapshotDir: dir,
      timeoutMs: 1000,
      perNet: [{ net: "N", widthMm: 0.35 }],
    });
    expect(await readFile(join(dir, "received.dru"), "utf8")).toContain("(min 0.35mm)");
    expect(await readFile(join(dir, "board.kicad_dru"), "utf8")).toBe(rules);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
