import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cli = resolve(import.meta.dir, "../../../scripts/compare-assembly-output.ts");
const header = "Designator,Mid X,Mid Y,Layer,Rotation\r\n";
const bom = 'Comment,Designator,Footprint,JLCPCB Part #\r\n"10k, 1%","R1, R2",0603,C1\r\n';
const cpl = header + "R1,1,2,Top,0\nR2,2,2,Top,0\n";

function run(files: Record<string, string> = {}, status = 0, extra: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "assembly-"));
  try {
    const args = [];
    const inputs = { "before-bom": bom, "before-cpl": cpl, "after-bom": bom, "after-cpl": cpl, ...files };
    for (const [name, text] of Object.entries(inputs)) {
      writeFileSync(join(dir, name), text);
      args.push("--" + name, name);
    }
    const result = Bun.spawnSync([process.execPath, cli, ...args, ...extra], { cwd: dir });
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(status);
    expect(readdirSync(dir).sort()).toEqual(Object.keys(inputs).sort());
    for (const [name, text] of Object.entries(inputs)) expect(readFileSync(join(dir, name), "utf8")).toBe(text);
    return JSON.parse(result.stdout.toString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("76 grouped refs reordered with exactly two rotation changes", () => {
  const refs = Array.from({ length: 76 }, (_, i) => "R" + (i + 1));
  const rows = refs.map((ref, i) => `${ref},${i},-2,Top,0`);
  const grouped = (items: string[]) => `Designator,LCSC Part #\n"${items.join(", ")}",C7`;
  const data = run({
    "before-bom": grouped(refs), "after-bom": grouped([...refs].reverse()),
    "before-cpl": header + rows.join("\n"),
    "after-cpl": header + rows.map((r, i) => i < 2 ? r.slice(0, -1) + "90" : r).reverse().join("\n"),
  }, 0, ["--shared-convention", "jlc"]);
  expect(data.after).toMatchObject({ bomCount: 76, cplCount: 76 });
  expect(data.bom).toEqual({ added: [], removed: [], changed: [] });
  expect(data.cpl.changed).toEqual(["R1", "R2"].map((ref, x) => ({
    ref, fields: ["rotation"], before: { x, y: -2, side: "top", rotation: 0 },
    after: { x, y: -2, side: "top", rotation: 90 },
  })));
});

test("identical, reordered, and wrapped rotations have no deltas", () => {
  for (const content of [cpl, header + "R2,2,2,top,-360\nR1,1,2,Top,360"]) {
    const data = run({ "after-cpl": content });
    expect(data.cpl).toEqual({ added: [], removed: [], changed: [] });
    expect(data.sourceIdentity).toBe("unknown");
    expect(data.before.unknown).toEqual({
      value: [], footprint: [], manufacturer: ["R1", "R2"], vendor: [], dnp: ["R1", "R2"], mpn: ["R1", "R2"],
    });
  }
});

test("fractional turns compare exactly across signs, exponents and trailing zeros", () => {
  const data = run({
    "before-cpl": header + "R1,1,2,Top,0.1\nR2,2,2,Top,-720.1000",
    "after-cpl": header + "R1,1,2,Top,360.1\nR2,2,2,Top,+3.59900E+2",
  });
  expect(data.cpl.changed).toEqual([]);
  const moved = run({
    "before-cpl": header + "R1,1,2,Top,-359900e-3\nR2,2,2,Top,720.10",
    "after-cpl": header + "R1,1.000000000000001,2,Top,.10\nR2,2,2.000000000000001,Bottom,1e-1",
  });
  expect(moved.cpl.changed.map((change: { fields: string[] }) => change.fields)).toEqual([["x"], ["side", "y"]]);
  expect(moved.cpl.changed[0].before.rotation).toBe(0.1);
  expect(moved.cpl.changed[1].before.rotation).toBe(0.1);
});

test("distinct decimals survive comparison even when numeric output rounds them together", () => {
  const data = run({
    "before-cpl": header + "R1,1,2,Top,0.1\nR2,2,2,Top,359.99999999999999999",
    "after-cpl": header + "R1,1,2,Top,360.100000000000000001\nR2,2,2,Top,360",
  });
  expect(data.cpl.changed.map((change: { fields: string[] }) => change.fields)).toEqual([["rotation"], ["rotation"]]);
  expect(data.cpl.changed[0].after.rotation).toBe(0.1);
  const tiny = run({ "after-cpl": header + "R1,1,2,Top,1e-20\nR2,2,2,Top,-1e-20" });
  expect(tiny.cpl.changed.map((change: { ref: string }) => change.ref)).toEqual(["R1", "R2"]);
});

test("reject malformed, nonfinite and out-of-bounds decimal rotations", () => {
  const boundary = run({
    "before-cpl": header + "R1,1,2,Top,50e-325\nR2,2,2,Top,1e308",
    "after-cpl": header + "R1,1,2,Top,5e-324\nR2,2,2,Top,280",
  });
  expect(boundary.cpl.changed).toEqual([]);
  for (const angle of ["1e", "0x10", "1e309", "1e-1000000000", "1e-325", "1".repeat(1025) + "e-1024"]) {
    expect(run({ "after-cpl": cpl.replace("Top,0", "Top," + angle) }, 2).error).toContain("Invalid Rotation");
  }
});

test("same refs and vendor reveal value, footprint and manufacturer deltas independently of placement", () => {
  const data = run({
    "before-bom": 'Comment,Designator,Footprint,JLCPCB Part #,Manufacturer\n"10k, 1%","R1,R2",0603,C1,Example',
    "after-bom": 'Value,Designator,Footprint,LCSC Part #,Manufacturer\n22k,R1,0603,C1,Example\n"10k, 1%",R2,0805,C1,Other',
  });
  expect(data.bom.changed).toEqual([
    expect.objectContaining({
      ref: "R1", fields: ["value"],
      before: expect.objectContaining({ value: "10k, 1%" }), after: expect.objectContaining({ value: "22k" }),
    }),
    expect.objectContaining({
      ref: "R2", fields: ["footprint", "manufacturer"],
      before: expect.objectContaining({ footprint: "0603", manufacturer: "Example" }),
      after: expect.objectContaining({ footprint: "0805", manufacturer: "Other" }),
    }),
  ]);
  expect(data.cpl).toEqual({ added: [], removed: [], changed: [] });
});

test("blank and absent BOM evidence stays unknown on the corresponding side", () => {
  const data = run({
    "before-bom": "Designator,Value,Footprint\nR1,,0603\nR2,10k,",
    "after-bom": "Designator,Comment,Footprint,Manufacturer\nR1,10k,,Example\nR2,,0805,Example",
  });
  expect(data.before.unknown).toMatchObject({ value: ["R1"], footprint: ["R2"], manufacturer: ["R1", "R2"] });
  expect(data.after.unknown).toMatchObject({ value: ["R2"], footprint: ["R1"], manufacturer: [] });
  expect(data.bom.changed).toEqual([]);
  expect(run({ "after-bom": "Designator,Comment,Value\nR1,10k,22k" }, 2).error).toContain("Conflicting Comment/Value");
});

test("unknown convention, side and center changes, exact same-side warnings only", () => {
  const data = run({
    "after-bom": 'Designator\n"R1,R2,U1"',
    "after-cpl": header + "R1,1,2,Bottom,0\nR2,1,2,Top,0\nU1,1,2,Top,0",
  });
  expect(data.convention).toBe("unknown");
  expect(data.placementInterpretation).toContain("raw");
  expect(data.after.coincidentCenterWarnings).toEqual([["R2", "U1"]]);
  expect(data.cpl.added).toEqual(["U1"]);
  expect(data.cpl.changed.map((change: { fields: string[] }) => change.fields)).toEqual([["side"], ["x"]]);
  expect(data.bom.changed).toEqual([]);
});

test("explicit DNP, MPN and vendor changes, fitted evidence conflicts", () => {
  const columns = "Designator,MPN,DNP,LCSC Part #\n";
  const data = run({
    "before-bom": columns + "R1,A,no,C1\nR2,B,no,C2",
    "after-bom": columns + "R1,A,yes,C1\nR2,D,no,C3\nC1,X,yes,C4\nC2,Y,no,C5",
    "after-cpl": header + "R1,0,0,Top,0\nU1,1,1,Bottom,0",
  }, 1);
  expect(data.after).toMatchObject({ dnp: ["C1", "R1"], placedDnp: ["R1"], missingBom: ["U1"], missingCpl: ["C2", "R2"] });
  expect(data.cpl.removed).toEqual(["R2"]);
  expect(data.bom.changed[0].fields).toEqual(["dnp"]);
  expect(data.bom.changed[1].fields).toEqual(["mpn", "vendor"]);
});

test("reject missing, duplicate and malformed records", () => {
  for (const [name, text, reason] of [
    ["bom", 'Designator\n"R1,R1"', "Duplicate"],
    ["cpl", cpl + "R1,1,2,Top,0", "Duplicate"],
    ["bom", "", "header"], ["cpl", header, "Missing data"],
    ["cpl", cpl.replace("Mid Y", "Mid X"), "duplicate"],
    ["cpl", cpl.replace("Top,0", "Top,Infinity"), "Rotation"],
    ["cpl", cpl.replace("1,2", ",2"), "Mid X"],
    ["cpl", cpl.replace("Top", "Front"), "Layer"],
    ["bom", 'Designator\n"R1', "quote"], ["bom", 'Designator\n"R1"x', "quote"],
    ["bom", "Designator\nR1,R2", "field count"], ["bom", 'Designator\n"R1,"', "Designator"],
  ] as const) expect(run({ ["after-" + name]: text }, 2).error).toContain(reason);
  expect(run({}, 2, ["--before-cpl", "missing.csv"]).error).toContain("Duplicate");
  expect(run({}, 2, ["--before-manifest", "missing.json"]).error).toContain("ENOENT");
});

test("only supplied bytes establish identity, exact relative manifest keys only", () => {
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const manifest = JSON.stringify({
    sources: { pcb: sha("board") },
    files: { "before-bom": sha(bom), "sub/after-bom": sha(bom), "after-cpl": sha(cpl.trim()) },
  });
  const inputs = { "before-manifest": manifest, "after-manifest": manifest };
  const claims = run(inputs, 1);
  expect(claims.manifestSourceClaims).toBe("match");
  expect(claims.sourceIdentity).toBe("unknown");
  expect(claims.before.provenance.pcb.status).toBe("unknown");
  expect(claims.before.provenance.bom.status).toBe("match");
  expect(claims.after.provenance.bom.status).toBe("unknown");
  expect(claims.after.provenance.cpl.status).toBe("mismatch");
  const bytes = run({ ...inputs, "before-pcb": "board", "after-pcb": "changed" }, 1);
  expect(bytes.sourceIdentity).toBe("mismatch");
  expect(bytes.before.provenance.pcb.status).toBe("match");
  expect(bytes.after.provenance.pcb.status).toBe("mismatch");
});


test("CLI help and missing required evidence", () => {
  const help = Bun.spawnSync([process.execPath, cli, "--help"]);
  expect(help.exitCode).toBe(0);
  expect(help.stdout.toString()).toContain("--shared-convention");
  const missing = Bun.spawnSync([process.execPath, cli]);
  expect(missing.exitCode).toBe(2);
  expect(JSON.parse(missing.stdout.toString()).error).toContain("--before-bom");
});

test("DNP without placement is separate from missing CPL evidence", () => {
  const data = run({
    "after-bom": "Designator,DNP\nR1,yes\nR2,no",
    "after-cpl": header + "R2,2,2,Top,0",
  });
  expect(data.after).toMatchObject({ dnp: ["R1"], placedDnp: [], missingCpl: [] });
  expect(data.bom.changed).toEqual([]);
});
