import { expect, test } from "bun:test";
import { clampFindIndex, findCountLabel, findInSegments, foldForFind, stepFindIndex } from "./find-in-text";

test("finds every non-overlapping match, ignoring case", () => {
  expect(findInSegments(["Via and VIA, via"], "via")).toEqual([
    { start: { segment: 0, offset: 0 }, end: { segment: 0, offset: 3 } },
    { start: { segment: 0, offset: 8 }, end: { segment: 0, offset: 11 } },
    { start: { segment: 0, offset: 13 }, end: { segment: 0, offset: 16 } },
  ]);
  expect(findInSegments(["aaaa"], "aa")).toHaveLength(2);
});

test("an empty query or empty text matches nothing", () => {
  expect(findInSegments(["some text"], "")).toEqual([]);
  expect(findInSegments([], "x")).toEqual([]);
  expect(findInSegments(["", ""], "x")).toEqual([]);
});

test("a match can span segments split by inline formatting", () => {
  // "Use a **10 k** resistor" renders as three text nodes.
  expect(findInSegments(["Use a ", "10 k", " resistor"], "a 10 k res")).toEqual([
    { start: { segment: 0, offset: 4 }, end: { segment: 2, offset: 4 } },
  ]);
});

test("a match that ends on a segment boundary ends inside that segment", () => {
  expect(findInSegments(["foo", "bar"], "foo")).toEqual([
    { start: { segment: 0, offset: 0 }, end: { segment: 0, offset: 3 } },
  ]);
  expect(findInSegments(["foo", "", "bar"], "bar")).toEqual([
    { start: { segment: 2, offset: 0 }, end: { segment: 2, offset: 3 } },
  ]);
});

test("line breaks and non-breaking spaces in the text match a typed space", () => {
  expect(findInSegments(["ground\nplane", "ground plane"], "ground plane")).toHaveLength(2);
});

test("folding never changes the length", () => {
  for (const text of ["İstanbul", "Straße\tΩ", "a\r\nb"]) expect(foldForFind(text)).toHaveLength(text.length);
  expect(findInSegments(["İx"], "x")).toEqual([{ start: { segment: 0, offset: 1 }, end: { segment: 0, offset: 2 } }]);
});

test("limit caps the number of matches", () => {
  expect(findInSegments(["a a a a"], "a", 2)).toHaveLength(2);
});

test("stepping wraps in both directions", () => {
  expect(stepFindIndex(0, 3, 1)).toBe(1);
  expect(stepFindIndex(2, 3, 1)).toBe(0);
  expect(stepFindIndex(0, 3, -1)).toBe(2);
  expect(stepFindIndex(-1, 3, 1)).toBe(0);
  expect(stepFindIndex(-1, 3, -1)).toBe(2);
  expect(stepFindIndex(0, 0, 1)).toBe(-1);
});

test("clamping keeps the index in range", () => {
  expect(clampFindIndex(5, 3)).toBe(2);
  expect(clampFindIndex(-1, 3)).toBe(0);
  expect(clampFindIndex(1, 0)).toBe(-1);
});

test("count label", () => {
  expect(findCountLabel("", -1, 0)).toBe("");
  expect(findCountLabel("x", -1, 0)).toBe("No results");
  expect(findCountLabel("x", 2, 12)).toBe("3 of 12");
});
