import { test, expect } from "bun:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { impact, loadEditEnv, parsePlan } from "../src/edit";
import { BOARD, PRO, SHEET } from "./edit-fixture";
test("reduced rail review reports counted pads and existing copper without a current guess", async () => {
  const dir = await mkdtemp(join(tmpdir(), "impact-facts-"));
  try {
    await writeFile(join(dir, "board.kicad_pcb"), BOARD);
    await writeFile(join(dir, "board.kicad_pro"), PRO);
    await writeFile(join(dir, "board.kicad_sch"), SHEET);
    const rep = impact(parsePlan({ id: "remove-c", remove: ["C3"] }), await loadEditEnv(dir));
    const gnd = rep.nets.GND!;
    expect(rep.review).toContain(
      `GND: pads ${gnd.pads_before} → ${gnd.pads_after}; existing copper ${gnd.copper_mm} mm, ${gnd.vias} vias`,
    );
    expect(rep.review.join("\n")).not.toMatch(
      /current|may now|would serve nothing|switching\/templated/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
