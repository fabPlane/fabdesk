import { describe, expect, test } from "bun:test";
import { classifyVias, newViasInPads, viaInPadPolicy, viaInPadReport } from "../src/release/viaproc";

const board = (vias: string) => `(kicad_pcb (version 20250114)
	(layers (0 "F.Cu" signal) (2 "B.Cu" signal))
	(footprint "Lib:R" (layer "F.Cu") (at 10 10 0)
		(property "Reference" "R1" (at 0 0))
		(pad "1" smd rect (at -1 0) (size 0.8 0.8) (layers "F.Cu" "F.Paste") (net "SIG"))
		(pad "2" smd rect (at 1 0) (size 0.8 0.8) (layers "F.Cu" "F.Paste") (net "GND")))
	${vias}
)`;
const via = (x: number, y: number, net: string, uuid: string) => `(via (at ${x} ${y}) (size 0.5) (drill 0.3) (layers "F.Cu" "B.Cu") (net "${net}") (uuid "${uuid}"))`;

describe("via-in-pad policy", () => {
  test("only allow:true with a non-empty basis allows via-in-pad", () => {
    expect(viaInPadPolicy(undefined).allowed).toBe(false);
    expect(viaInPadPolicy({ allow: true }).allowed).toBe(false);
    expect(viaInPadPolicy({ allow: true, basis: "  " }).allowed).toBe(false);
    expect(viaInPadPolicy({ allow: false, basis: "x" }).allowed).toBe(false);
    expect(viaInPadPolicy({ allow: true, basis: " filled+capped, quoted by fab " })).toEqual({ allowed: true, basis: "filled+capped, quoted by fab" });
  });

  test("new vias in pads: a via already in the same pads on the same net is not new, even with a new uuid", () => {
    const before = classifyVias(board(via(9, 10, "SIG", "a") + via(20, 20, "SIG", "b")));
    // the SIG via re-created in R1.1 (new uuid), a new GND via in R1.2, a new via clear of every pad
    const after = classifyVias(board(via(9.1, 10, "SIG", "c") + via(11, 10, "GND", "d") + via(25, 25, "SIG", "e")));
    expect(newViasInPads(before, after).map((v) => [v.net, v.in_component_lands])).toEqual([["GND", ["R1.2"]]]);
  });

  test("a via moved to other pads keeps no allowance, so it cannot hide a new via in the pads it left", () => {
    const before = classifyVias(board(via(9, 10, "SIG", "a")));
    // via a moves from R1.1 to R1.2 keeping its uuid (now on R1.2's net); a new via b goes into R1.1
    const after = classifyVias(board(via(11, 10, "GND", "a") + via(9.1, 10, "SIG", "b")));
    expect(newViasInPads(before, after).map((v) => [v.uuid, v.in_component_lands])).toEqual([["a", ["R1.2"]]]);
    // the same via left in place is not new; one allowance covers one via
    expect(newViasInPads(before, classifyVias(board(via(9, 10, "SIG", "a"))))).toEqual([]);
    expect(newViasInPads(before, classifyVias(board(via(9, 10, "SIG", "a") + via(9.1, 10, "SIG", "b")))).map((v) => v.uuid)).toEqual(["b"]);
  });

  test("a via that stayed in its pad is not new when only its net's name changed", () => {
    const before = classifyVias(board(via(11, 10, "Net-(R1-Pad2)", "a")));
    expect(newViasInPads(before, classifyVias(board(via(11, 10, "GND", "a"))))).toEqual([]);
    // the same with a new uuid (a reroute) and a renamed net
    expect(newViasInPads(before, classifyVias(board(via(11.05, 10, "GND", "z"))))).toEqual([]);
  });

  test("pads that share a label are told apart: a via moving between them is new", () => {
    const twoMp = (vias: string) => `(kicad_pcb (version 20250114)
	(layers (0 "F.Cu" signal) (2 "B.Cu" signal))
	(footprint "Conn:USB" (layer "F.Cu") (at 10 10 0) (uuid "fp-j1")
		(property "Reference" "J1" (at 0 0))
		(pad "MP" smd rect (at -3 0) (size 1 1) (layers "F.Cu") (net "GND"))
		(pad "MP" smd rect (at 3 0) (size 1 1) (layers "F.Cu") (net "GND")))
	(footprint "R:R" (layer "F.Cu") (at 30 10 0) (uuid "fp-a") (property "Reference" "REF**" (at 0 0)) (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "N")))
	(footprint "R:R" (layer "F.Cu") (at 40 10 0) (uuid "fp-b") (property "Reference" "REF**" (at 0 0)) (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net "N")))
	${vias}
)`;
    // the via moves from J1's left MP pad to its right one (same uuid, same label "J1.MP")
    expect(newViasInPads(classifyVias(twoMp(via(7, 10, "GND", "a"))), classifyVias(twoMp(via(13, 10, "GND", "a")))).map((v) => v.uuid)).toEqual(["a"]);
    // a via in one unannotated REF** part replaced by one in the other
    expect(newViasInPads(classifyVias(twoMp(via(30, 10, "N", "b"))), classifyVias(twoMp(via(40, 10, "N", "c")))).map((v) => v.uuid)).toEqual(["c"]);
    // unchanged: nothing new
    expect(newViasInPads(classifyVias(twoMp(via(7, 10, "GND", "a"))), classifyVias(twoMp(via(7, 10, "GND", "a"))))).toEqual([]);
  });

  test("a footprint swap (same footprint uuid, new pad uuids, pads reordered) keeps a via already in its pad", () => {
    const r1 = (padUuid: string, reorder: boolean, vias: string) => {
      const p1 = `(pad "1" smd rect (at -1 0) (size 0.8 0.8) (layers "F.Cu") (net "SIG") (uuid "${padUuid}"))`;
      const p2 = `(pad "2" smd rect (at 1 0) (size 0.8 0.8) (layers "F.Cu") (net "GND") (tstamp "${padUuid}-2"))`;
      return `(kicad_pcb (version 20250114)
	(layers (0 "F.Cu" signal) (2 "B.Cu" signal))
	(footprint "R:R" (layer "F.Cu") (at 10 10 0) (uuid "fp-1") (property "Reference" "R1" (at 0 0))
		${reorder ? p2 + p1 : p1 + p2})
	${vias}
)`;
    };
    const before = classifyVias(r1("pad-1", false, via(9, 10, "SIG", "v1")));
    // KiCad gave the pads new uuids and the new footprint lists them in another order
    expect(newViasInPads(before, classifyVias(r1("pad-new", true, via(9, 10, "SIG", "v1"))))).toEqual([]);
    // one allowance each: a second via in the same pad is new
    expect(newViasInPads(before, classifyVias(r1("pad-new", true, via(9, 10, "SIG", "v1") + via(9.1, 10, "SIG", "v2")))).map((v) => v.uuid)).toEqual(["v2"]);
    // the via moved to the other pad is new
    expect(newViasInPads(before, classifyVias(r1("pad-new", false, via(11, 10, "GND", "v1")))).map((v) => v.uuid)).toEqual(["v1"]);
  });

  test("the report names each new via in a pad and what to do, by policy", () => {
    const before = board("");
    const after = board(via(11, 10, "GND", "d"));
    const avoid = viaInPadReport(before, after, viaInPadPolicy(undefined));
    expect(avoid.vias).toEqual([{ net: "GND", x: 11, y: 10, lands: ["R1.2"] }]);
    expect(avoid.text).toContain("1 new via(s) in solder pads, not allowed");
    expect(avoid.text).toContain("GND at (11, 10) in R1.2");
    expect(avoid.text).toContain("board.intent.json viaInPad {allow:true,basis}");
    const allowed = viaInPadReport(before, after, viaInPadPolicy({ allow: true, basis: "BGA escape" }));
    expect(allowed.allowed).toBe(true);
    expect(allowed.text).toContain("allowed by board.intent.json viaInPad (BGA escape)");
    expect(viaInPadReport(before, board(via(30, 30, "GND", "x")), viaInPadPolicy(undefined)).text).toBe("Via-in-pad: no new vias in solder pads.");
  });
});
