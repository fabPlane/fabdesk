import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod/v4";
import type { ToolContext } from "../registry";
import { ok, requireSchematic, throwIfAborted } from "./common";

// Native names are opaque lookup keys. Only interned IDs enter the simulator.
const node = /^(?:[A-Za-z][A-Za-z0-9_]{0,31}|[1-9][0-9]{0,8}|(?:\/[A-Za-z][A-Za-z0-9_]{0,31}){1,4}|Net-_[RV][1-9][0-9]{0,5}-(?:-|[A-Za-z][A-Za-z0-9_]{0,31})_)$/;
const reference = /^[RV][1-9][0-9]{0,5}$/;
const voltage = z.number().min(-1000).max(1000);
const resistance = z.number().min(0.001).max(1e9);
const overrides = z.record(z.string().regex(reference), z.number()).refine((values) => {
  const entries = Object.entries(values);
  return (
    entries.length >= 1 &&
    entries.length <= 16 &&
    entries.every(([ref, value]) => (ref.startsWith("R") ? resistance : voltage).safeParse(value).success)
  );
}, "Specify 1–16 exact R/V references in ohms (0.001–1e9) or volts (±1000)");

export const cornerSchema = z
  .strictObject({
    targetNode: z.string().regex(node).describe(
      "Exact case-sensitive KiCad SPICE node, e.g. OUT, /OUT, /Sheet/OUT or Net-_R1--_. No aliases.",
    ),
    minV: voltage,
    maxV: voltage,
    cases: z.array(overrides).min(1).max(16).describe("Explicit overrides per case, e.g. [{R1:1000,V1:5}]"),
  })
  .refine((c) => c.minV <= c.maxV, "minV must not exceed maxV");

type Corners = z.infer<typeof cornerSchema>;

// Only these fixed validation messages may cross the tool boundary.
class UnsupportedCorner extends Error {}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new UnsupportedCorner(message);
}

const scales = new Map([
  ["", 1],
  ["u", 1e-6],
  ["m", 1e-3],
  ["k", 1e3],
  ["meg", 1e6],
  ["g", 1e9],
]);
function nominal(token: string, resistor: boolean) {
  const parts = /^([+-]?\d+(?:\.\d+)?(?:e[+-]?\d{1,2})?)(u|m|k|meg|g)?$/i.exec(token);
  check(parts, "Unsupported component value");
  const value = Number(parts[1]) * scales.get(parts[2]?.toLowerCase() ?? "")!;
  check((resistor ? resistance : voltage).safeParse(value).success, "Component value outside limits");
  return value;
}

// Consume the entire export before generating any input for ngspice.
function verify(text: string, corners: Corners) {
  check(!/[^\x20-\x7e\t\n]/.test(text), "Invalid export characters");
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  check(lines.shift() === ".title KiCad schematic" && lines.pop() === ".end", "Unsupported deck framing");
  check(lines.length <= 64, "Too many components");
  const refs = new Set<string>();
  const nodes = new Map([["0", "0"]]);
  const folded = new Set<string>();
  const driven = new Set<string>();
  function intern(name: string) {
    if (!nodes.has(name)) {
      check(
        node.test(name) && !folded.has(name.toLowerCase()) && !/(?:^|\/)gnd$/i.test(name),
        "Unsupported or ambiguous node",
      );
      folded.add(name.toLowerCase());
      nodes.set(name, `n${nodes.size}`);
    }
    return nodes.get(name)!;
  }
  const devices = lines.map((line) => {
    const [ref, a, b, ...tokens] = line.split(/[ \t]+/);
    check(
      ref && reference.test(ref) && !refs.has(ref) && a && b && a !== b,
      "Unsupported or duplicate device",
    );
    refs.add(ref);
    const resistor = ref.startsWith("R");
    if (!resistor) {
      check(b === "0" && !driven.has(a), "Expected distinct ground-referenced sources");
      driven.add(a);
      if (tokens[0]?.toUpperCase() === "DC") tokens.shift();
    }
    check(tokens.length === 1, "Unsupported device syntax");
    return { ref, a: intern(a), b: intern(b), value: nominal(tokens[0]!, resistor) };
  });
  const target = nodes.get(corners.targetNode);
  check(target && driven.size && devices.length > driven.size, "Missing target, source or resistor");
  const reached = new Set(["0"]);
  for (let i = 0; i < devices.length; i++) {
    for (const { a, b } of devices) {
      if (reached.has(a) || reached.has(b)) reached.add(a).add(b);
    }
  }
  check(reached.size === nodes.size, "Floating network");
  for (const values of corners.cases)
    check(
      Object.keys(values).every((ref) => refs.has(ref)),
      "Missing reference",
    );
  return {
    column: `v(${target})`,
    deck(values: Record<string, number>) {
      const lines = devices.map(({ ref, a, b, value }) => `${ref} ${a} ${b} ${values[ref] ?? value}`);
      return ["* DC corner", ...lines, ".end"].join("\n");
    },
  };
}

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

async function schematicHash(path: string) {
  const limit = 8 * 1024 * 1024;
  const bytes = await Bun.file(path)
    .slice(0, limit + 1)
    .bytes();
  check(bytes.length > 0 && bytes.length <= limit, "Empty or oversized schematic");
  return sha256(bytes);
}

export async function runCorners(ctx: ToolContext, corners: Corners, analysis: string, engine: string) {
  const deadline = AbortSignal.timeout(15000);
  const signal = AbortSignal.any([ctx.signal, deadline]);
  const evidence = {
    analysis,
    engine,
    ...corners,
    ...(ctx.board ? { board: ctx.board } : {}),
  };
  const hashes: { schematicSha256?: string; netlistSha256?: string } = {};
  const results: { index: number; voltageV: number; status: "PASS" | "FAIL" }[] = [];
  let stage = "Unsupported analysis or engine";
  let dir: string | undefined;
  try {
    throwIfAborted(signal);
    check(analysis === "op" && engine === "ngspice", stage);
    stage = "Schematic or KiCad unavailable";
    const schematic = await requireSchematic(ctx.requireProject());
    const cli = await ctx.services.kicad.resolveCli(signal);
    signal.throwIfAborted();
    check(cli, stage);
    hashes.schematicSha256 = await schematicHash(schematic);
    dir = await mkdtemp(join(tmpdir(), "fabdesk-corners-"));
    const output = join(dir, "export.cir");
    stage = "SPICE export unavailable";
    await ctx.services.kicad.exportNetlist(cli, { schematic, output, format: "spice", signal });
    signal.throwIfAborted();
    check(hashes.schematicSha256 === (await schematicHash(schematic)), "Schematic changed during export");
    const bytes = await Bun.file(output).slice(0, 16385).bytes();
    stage = "Unsupported or oversized SPICE export";
    check(bytes.length <= 16384, stage);
    hashes.netlistSha256 = sha256(bytes);
    const circuit = verify(Buffer.from(bytes).toString("latin1").replaceAll("\r\n", "\n"), corners);
    stage = "ngspice unavailable";
    signal.throwIfAborted();
    const path = await ctx.services.sim.findNgspice(ctx.services.settings().ngspicePath, signal);
    check(path, stage);
    for (const [index, values] of corners.cases.entries()) {
      signal.throwIfAborted();
      stage = `Missing or unreliable operating point for case ${index}`;
      const result = await ctx.services.sim.runSpiceSimulation({
        engine,
        ngspicePath: path,
        strictOp: true,
        analysis: { type: "op" },
        netlist: circuit.deck(values),
        signal,
      });
      signal.throwIfAborted();
      const { rows, columns } = result;
      const row = rows[0];
      check(
        result.engine === engine &&
          result.analysis === analysis &&
          rows.length === 1 &&
          row &&
          row.length === columns.length &&
          row.every(Number.isFinite) &&
          new Set(columns).size === columns.length,
        stage,
      );
      const voltageV = row[columns.indexOf(circuit.column)];
      check(voltageV !== undefined && Number.isFinite(voltageV), stage);
      const status = voltageV >= corners.minV && voltageV <= corners.maxV ? "PASS" : "FAIL";
      results.push({ index, voltageV, status });
    }
    const status = results.some((r) => r.status === "FAIL") ? "FAIL" : "PASS";
    return ok(
      `${status} · ${corners.targetNode} [${corners.minV}, ${corners.maxV}] V\n` +
        results.map((r) => `Case ${r.index}: ${r.voltageV} V ${r.status}`).join("\n"),
      { ...evidence, ...hashes, status, results },
    );
  } catch (error) {
    throwIfAborted(ctx.signal);
    const reason = deadline.aborted
      ? "Corner check timed out"
      : error instanceof UnsupportedCorner
        ? error.message
        : stage;
    return ok(`UNKNOWN · ${reason}`, { ...evidence, ...hashes, status: "UNKNOWN", reason, results });
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
