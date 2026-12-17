import {test,expect} from "bun:test";
import {join} from "node:path";
import {writeFile} from "node:fs/promises";
import {createRegistry,type CoreServices} from "../src";
import { contextFactory,mockServices,tempProject } from "./mock-services";
const BOARD = (extra = "") => `(kicad_pcb (version 20241229) (generator "pcbnew")
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal))
  (footprint "R_0402" (layer "F.Cu") (at 10 10 90)
    (property "Reference" "R1" (at 0 0 0) (layer "F.SilkS"))
    (property "Value" "10k" (at 0 0 0) (layer "F.Fab"))
    (property "LCSC" "C25744" (at 0 0 0) (layer "F.Fab"))
    (pad "1" smd roundrect (at -0.5 0) (size 0.5 0.6) (layers "F.Cu") (net 1 "A"))
    (pad "2" smd roundrect (at 0.5 0) (size 0.5 0.6) (layers "F.Cu") (net 2 "B")))
  ${extra}
  (gr_rect (start 0 0) (end 30 20) (stroke (width 0.05)) (layer "Edge.Cuts")))`;

async function setup(boardText = BOARD(), overrides: Partial<CoreServices> = {}) {
  const project = await tempProject("rel");
  await writeFile(join(project.dir, "board.kicad_pcb"), boardText);
  const services = mockServices([project], overrides);
  const registry = createRegistry();
  const factory = contextFactory(services, project);
  const call = async (name: string, args: Record<string, unknown> = {}) => (await registry.invoke(name, args, (ref) => factory({ def: registry.get(name)!, projectRef: ref, signal: new AbortController().signal, progress: () => {} }))) as { text?: string; json?: any; isError?: boolean };
  return { project, services, registry, call };
}

  test("JLC BOM exports distinguish plug-in modules and a speaker seat from verified placements", async () => {
    const { call } = await setup(BOARD(`
      (footprint "Connector:PinSocket_1x07_P2.54mm_Vertical" (layer "F.Cu") (at 6 4)
        (property "Reference" "J3") (property "Value" "MAX98357A"))
      (gr_circle (center 20 10)(end 27 10)(layer "F.SilkS"))
      (gr_text "8 OHM" (at 20 10)(layer "F.SilkS"))`));
    const r=await call("board_export",{target:"bom_jlc",offline:true});
    expect(r.json.verifySeparateSourcing).toEqual(["MAX98357A (J3)", "Speaker (silkscreen seat)"]);
    expect(r.text).toContain("PCB BOM covers placements only");
  });
