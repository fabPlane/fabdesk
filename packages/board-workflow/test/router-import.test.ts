import { expect, test } from "bun:test";
import { addNewCopper, copperItems, nameCopperNets, replaceCopper } from "../src/layout/text";

const seg = (net: string, end: number) => `(segment (start 0 0) (end ${end} 0) (width 0.2) (layer "F.Cu") (net ${net}) (uuid "s${end}"))`;
const arc = (net: string) => `(arc (start 1 0) (mid 2 1) (end 3 0) (width 0.2) (layer "F.Cu") (net ${net}) (uuid "a"))`;
const via = (net: string) => `(via (at 1 0) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net ${net}) (uuid "v"))`;
const board = (...items: string[]) => `(kicad_pcb (version 20250114) (net 1 "A") (net 2 "FROZEN")\n${items.join("\n")}\n)`;
const items = (text: string) => copperItems(text).map(({span}) => text.slice(...span));

test("scoped import replaces shortened, rewritten and deleted copper; freezes all other content", () => {
  const frozen = seg('"FROZEN"', 20);
  const native = board(seg('"A"', 10), via('"A"'), arc('"A"'), frozen);
  const routed = board(seg('"A"', 4), arc('"A"').replace('(mid 2 1)', '(mid 2 2)'), seg('"FROZEN"', 99));
  const result = replaceCopper(native, routed, new Set(["A"]));
  expect(items(result.text)).toEqual([frozen, seg('"A"', 4), arc('"A"').replace('(mid 2 1)', '(mid 2 2)')]);
  expect(replaceCopper(result.text, routed, new Set(["A"])).text).toBe(result.text);
  expect(items(replaceCopper(native, board(frozen), new Set(["A"])).text)).toEqual([frozen]);
  expect(replaceCopper(native, routed, new Set()).text).toBe(native);
});

test("numeric net tables work regardless of indentation; frozen numeric copper stays byte exact", () => {
  const frozen = seg('2', 20);
  const native = board(seg('1', 10), via('1'), arc('1'), frozen);
  const routed = board(seg('1', 4), arc('1'));
  expect(nameCopperNets(routed).renamed).toBe(2);
  const result = replaceCopper(native, routed, new Set(["A"]));
  expect(items(result.text)).toEqual([frozen, seg('"A"', 4), arc('"A"')]);
  expect(replaceCopper(result.text, routed, new Set(["A"])).text).toBe(result.text);
});

test("legacy add import honors router removals and includes arcs", () => {
  const native = board(seg('"A"', 10), via('"A"'));
  const routed = board(seg('"A"', 4), arc('"A"'));
  const result = addNewCopper(native, native, routed);
  expect(items(result.text)).toEqual(items(routed));
  expect(addNewCopper(result.text, native, routed).text).toBe(result.text);
});

import { sesImport } from "../src/layout/ses";
test("SES selected nets are complete results, including rewritten and deleted input copper", () => {
  const native = board(seg('"A"', 10), via('"A"'), arc('"A"'), seg('"FROZEN"', 20)).replace('(version 20250114)', '(version 20250114) (layers (0 "F.Cu" signal) (2 "B.Cu" signal))');
  const ses = '(session x (routes (resolution mm 1) (network_out (net A (wire (path F.Cu 0.2 0 0 4 0))))))';
  const result = sesImport(native, ses);
  expect(items(result.text)).toHaveLength(2);
  expect(result.text).not.toContain('(end 10 0)');
  expect(result.text).toContain(seg('"FROZEN"', 20));
  expect(sesImport(result.text, ses).text).toBe(result.text);
});

test("SES protected geometry survives and an explicitly empty selected net deletes its copper", () => {
  const native = board(seg('"A"', 4), via('"A"'), seg('"FROZEN"', 20)).replace('(version 20250114)', '(version 20250114) (layers (0 "F.Cu" signal) (2 "B.Cu" signal))');
  const protectedResult = sesImport(native, '(session x (routes (resolution mm 1) (network_out (net A (wire (path F.Cu 0.2 0 0 4 0) (type protect))))))');
  expect(items(protectedResult.text)).toEqual([seg('"FROZEN"', 20), seg('"A"', 4)]);
  expect(sesImport(protectedResult.text, '(session x (routes (resolution mm 1) (network_out (net A))))').text).not.toContain('(net "A") (uuid');
});
