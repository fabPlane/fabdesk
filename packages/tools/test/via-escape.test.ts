import { expect, test } from "bun:test";
import { viaEscapes } from "../src/v2/via-escape";

const board = (vias: string) => `(kicad_pcb (version 20250114)
	(layers (0 "F.Cu" signal) (2 "B.Cu" signal))
	(footprint "Lib:R" (layer "F.Cu") (at 10 10 0)
		(property "Reference" "R1" (at 0 0))
		(pad "1" smd rect (at -1 0) (size 0.8 0.8) (layers "F.Cu" "F.Paste") (net "SIG"))
		(pad "2" smd rect (at 1 0) (size 0.8 0.8) (layers "F.Cu" "F.Paste") (net "GND")))
	${vias}
)`;
const via = (x: number, y: number, net: string, uuid: string) => `(via (at ${x} ${y}) (size 0.5) (drill 0.3) (layers "F.Cu" "B.Cu") (net "${net}") (uuid "${uuid}"))`;

test("relocation reconnects both faces and leaves locked or existing vias alone", () => {
  const stems = ["F.Cu", "B.Cu"].map(layer =>
    `(segment (start 9 10) (end 5 10) (width 0.2) (layer "${layer}") (net "SIG"))`).join("\n");
  const routed = board(via(9, 10, "SIG", "a") + stems);
  const trials = [...viaEscapes(board(""), routed)];
  expect(trials.length).toBeGreaterThan(0);
  expect(trials[0]).toContain('(segment (start 9 10) (end 8.');
  expect([...viaEscapes(routed, routed)]).toEqual([]);
  expect([...viaEscapes(board(""), routed.replace("(via ", "(via (locked yes) "))]).toEqual([]);
});
