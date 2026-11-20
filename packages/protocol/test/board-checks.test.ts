import { describe, expect, test } from "bun:test";
import { acceptSummary, AcceptRecord, boardChecksLabel, boardReviewLabel, BoardChecks } from "../src/board-checks";

const base: BoardChecks = { used: true, state: "current", failing: [], baselineFailing: [], regressions: [], mode: "strict" };
describe("boardChecksLabel", () => {
  test("reports native counts without acceptance styling",()=>{
    expect(boardChecksLabel({...base,state:"none"})).toBe("KiCad DRC not measured yet");
    expect(boardChecksLabel({...base,state:"stale"})).toBe("KiCad DRC measured on an earlier design");
    expect(boardChecksLabel(base)).toContain("Legacy check record");
    expect(boardChecksLabel({...base,kicad:{errors:2,warnings:3,unconnected:4,parity:5},newItems:{errors:1,unconnected:2,parity:3}})).toBe("KiCad: 2 errors, 4 unconnected, 3 warnings; new: 1 errors, 2 unconnected, 3 parity");
  });
});

describe("board overview in the schema", () => {
  test("an older answer without the new fields still parses; the review label reads each state", () => {
    expect(BoardChecks.safeParse({ used: true, state: "none", failing: [], baselineFailing: [], regressions: [], mode: "strict" }).success).toBe(true);
    expect(boardReviewLabel({ state: "pass" })).toBe("Review: every finding settled");
    expect(boardReviewLabel({ state: "open", open: 3, mustFix: 1 })).toBe("Review: 3 findings open (1 must-fix)");
    expect(boardReviewLabel({ state: "none" })).toBe("Review not run");
  });
});

describe("acceptance records", () => {
  test("summary counts pass and na as passing; the record parses with defaults", () => {
    expect(acceptSummary([{ code: "A1", status: "pass" }, { code: "A2", status: "na" }, { code: "A3", status: "fail" }, { code: "A4", status: "error" }])).toEqual({ A1: true, A2: true, A3: false, A4: false });
    const r = AcceptRecord.parse({ at: "t", sha256: "x", results: [{ code: "A3", status: "fail" }] });
    expect(r.results[0]).toEqual({ code: "A3", status: "fail", figures: {}, evidence: [] });
    expect(AcceptRecord.safeParse({ at: "t", sha256: "x", results: [{ code: "A10", status: "pass" }] }).success).toBe(false);
  });
});

test("old check answers remain parseable without claiming native evidence",()=>{
 const state=BoardChecks.parse({...base,baseline:"unknown",failing:["A1"],regressions:[],mode:"no-regression"});
 expect(boardChecksLabel(state)).toContain("Legacy check record");
});
