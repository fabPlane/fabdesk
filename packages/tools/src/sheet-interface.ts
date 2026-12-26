import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { captureDesignRevisionFromDirectory } from "@fabdesk/board-diff";
import { kids, parseSexpr, quotedAtom, type SNode } from "@fabdesk/board-workflow";
import { AssemblyRelativePath } from "@fabdesk/protocol";
import { z } from "zod/v4";
import { ToolError } from "./registry";
import { assertValidKicadSchSexpr, readOwnedSchematicFile } from "./saved-schematic";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const sheetInterfaceSelector = z
  .object({
    symbolInstancePath: z
      .string()
      .max(2400)
      .describe("Full /rootUUID/sheetUUID/... path including the selected sheet UUID"),
    expectedRevision: hash.optional(),
    expectedChildSha256: hash.optional(),
  })
  .strict();

function fail(reason: string): never {
  throw new ToolError("Unknown sheet interface — " + reason, "precondition");
}

function one(nodes: SNode[], field: string) {
  if (nodes.length !== 1) fail("missing or duplicate " + field);
  return nodes[0]!;
}

function atom(node: SNode, index: number, field: string, quoted = false) {
  const value = node[index];
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value !== value.trim() ||
    /[\x00-\x1f]/.test(value) ||
    (quoted && !quotedAtom(node, index))
  )
    fail("malformed " + field);
  return value;
}

function field(node: SNode, key: string, quoted = false) {
  const child = one(kids(node, key), key);
  if (child.length !== 2) fail("malformed " + key);
  return atom(child, 1, key, quoted);
}

function identity(node: SNode) {
  const id = field(node, "uuid").toLowerCase();
  if (!uuid.test(id) || !/[1-9a-f]/.test(id)) fail("invalid UUID");
  return id;
}

function property(sheet: SNode, key: string) {
  const matches = kids(sheet, "property").filter(
    (p) => typeof p[1] === "string" && p[1].replace(/ /g, "").toLowerCase() === key,
  );
  return atom(one(matches, key), 2, key, true);
}

// Integer nanometres only. Never substitute the origin for an absent coordinate.
function point(node: SNode, key = "at") {
  const at = one(kids(node, key), key);
  const number = (i: number) => {
    const raw = atom(at, i, key);
    if (!/^-?\d{1,4}(?:\.\d{1,6})?$/.test(raw) || quotedAtom(at, i)) fail("invalid " + key);
    return Math.round(Number(raw) * 1e6);
  };
  if (at.length !== 3 && !(key === "at" && at.length === 4)) fail("invalid " + key);
  return { x: number(1), y: number(2), angle: at.length === 4 ? number(3) : 0 };
}

function ports(nodes: SNode[], parent: boolean) {
  const result = new Map<string, { name: string; uuid: string; direction: string; node: SNode }>();
  const ids = new Set<string>();
  for (const node of nodes) {
    const name = atom(node, 1, parent ? "sheet pin name" : "hierarchical label name", true);
    const direction = parent ? atom(node, 2, "pin direction") : field(node, "shape");
    if (
      quotedAtom(parent ? node : one(kids(node, "shape"), "shape"), parent ? 2 : 1) ||
      !["input", "output", "bidirectional", "tri_state", "passive"].includes(direction) ||
      node.slice(parent ? 3 : 2).some((item) => !Array.isArray(item))
    )
      fail("invalid port declaration");
    const id = identity(node);
    if (result.has(name) || ids.has(id)) fail("duplicate interface name or UUID");
    point(node);
    ids.add(id);
    result.set(name, { name, uuid: id, direction, node });
  }
  return result;
}

function exactInstance(node: SNode, path: string) {
  const projects = kids(one(kids(node, "instances"), "instances"), "project");
  const paths = projects.flatMap((project) => kids(project, "path"));
  return one(
    paths.filter((p) => atom(p, 1, "instance path", true).toLowerCase() === path),
    "instance annotation",
  );
}

// Positive evidence only: exact instance annotation and a cached, unmirrored,
// unit-one pin tip on the label or at the opposite endpoint of one wire.
function pinEvidence(child: SNode, path: string) {
  const cache = kids(one(kids(child, "lib_symbols"), "library cache"), "symbol");
  const refs = new Set<string>();
  const symbols = new Set<string>();
  const pins: Array<{ x: number; y: number; reference: string; number: string; symbolUuid: string }> = [];
  for (const symbol of kids(child, "symbol")) {
    const symbolUuid = identity(symbol);
    if (symbols.has(symbolUuid)) fail("duplicate symbol UUID");
    symbols.add(symbolUuid);
    const instance = exactInstance(symbol, path);
    const reference = field(instance, "reference", true);
    if (reference.includes("?") || refs.has(reference)) fail("ambiguous reference");
    refs.add(reference);
    const pose = point(symbol);
    if (
      pose.angle ||
      kids(symbol, "mirror").length ||
      field(instance, "unit") !== "1" ||
      field(symbol, "unit") !== "1" ||
      kids(symbol, "convert").length ||
      kids(symbol, "lib_name").length
    )
      continue;
    const libId = field(symbol, "lib_id", true);
    const lib = one(
      cache.filter((s) => s[1] === libId),
      "cached symbol",
    );
    if (kids(lib, "power").length || kids(lib, "extends").length) continue;
    const numbers = new Set<string>();
    for (const unit of kids(lib, "symbol")) {
      if (!/_[01]_[01]$/.test(atom(unit, 1, "unit", true))) continue;
      for (const pin of kids(unit, "pin")) {
        const number = atom(one(kids(pin, "number"), "pin number"), 1, "pin number", true);
        if (numbers.has(number)) fail("duplicate pin number");
        numbers.add(number);
        const tip = point(pin);
        pins.push({ x: pose.x + tip.x, y: pose.y - tip.y, reference, number, symbolUuid });
      }
    }
  }
  const wires = kids(child, "wire").map((w) => {
    const pts = one(kids(w, "pts"), "wire points");
    const xy = kids(pts, "xy");
    if (xy.length !== 2) fail("invalid wire");
    return xy.map((p) => point([p], "xy"));
  });
  return (label: SNode) => {
    const at = point(label);
    const matches = (p: { x: number; y: number }) => p.x === at.x && p.y === at.y;
    const ends = [at, ...wires.filter((w) => w.some(matches)).flat()];
    return pins
      .filter((p) => ends.some((e) => e.x === p.x && e.y === p.y))
      .map(({ reference, number, symbolUuid }) => ({ reference, number, symbolUuid }));
  };
}

export async function inspectSheetInterface(
  projectDir: string,
  root: string,
  selector: z.infer<typeof sheetInterfaceSelector>,
) {
  const [prefix, ...ids] = selector.symbolInstancePath.toLowerCase().split("/");
  if (prefix !== "" || ids.length < 2 || ids.some((id) => !uuid.test(id))) fail("expected full UUID path");
  const path = "/" + ids.join("/");
  const dir = await realpath(projectDir);
  const revision = await captureDesignRevisionFromDirectory(dir);
  if (selector.expectedRevision && selector.expectedRevision !== revision.revisionId)
    fail("stale design revision");
  let file = relative(projectDir, root).split(sep).join("/");
  const sources = [];
  const names = [];
  let parent: SNode | undefined;
  let child: SNode = [];
  const seen = new Set<string>();
  for (const [index, id] of ids.entries()) {
    const files = revision.sourceFiles.filter((f) => f.kind === "schematic" && f.path === file);
    if (files.length !== 1 || seen.has(file) || !AssemblyRelativePath.safeParse(file).success)
      fail("missing, ambiguous, cyclic or unowned schematic");
    seen.add(file);
    const bytes = await readOwnedSchematicFile(dir, join(dir, file)).catch(() =>
      fail("unowned or changed schematic"),
    );
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (files[0]!.sha256 !== sha256) fail("stale source hash");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    assertValidKicadSchSexpr(text, file);
    // parseSexpr has no comment syntax. Never treat a commented-out pin as evidence.
    if (text.replace(/"(?:[^"\\]|\\.)*"/g, "").includes(";")) fail("unsupported schematic comments");
    child = parseSexpr(text);
    const documentUuid = identity(child);
    if (!index && documentUuid !== id) fail("wrong root UUID");
    sources.push({ file, sha256, documentUuid, instanceUuid: id });
    const next = ids[index + 1];
    if (!next) break;
    parent = one(
      kids(child, "sheet").filter((s) => identity(s) === next),
      "sheet instance UUID",
    );
    if (kids(parent, "instances").length) {
      const parentPath = "/" + ids.slice(0, index + 1).join("/");
      exactInstance(parent, parentPath);
    }
    names.push(property(parent, "sheetname"));
    const filename = property(parent, "sheetfile");
    if (!AssemblyRelativePath.safeParse(filename).success || !filename.endsWith(".kicad_sch"))
      fail("unsupported sheet path");
    file = join(dirname(file), filename).split(sep).join("/");
  }
  if (selector.expectedChildSha256 && selector.expectedChildSha256 !== sources.at(-1)!.sha256)
    fail("stale child hash");
  const pins = ports(kids(parent!, "pin"), true);
  const labels = ports(kids(child, "hierarchical_label"), false);
  const keys = [...new Set([...pins.keys(), ...labels.keys()])].sort();
  if (!keys.length || keys.length > 512) fail("empty or oversized interface");
  let evidence: ReturnType<typeof pinEvidence> | undefined;
  try {
    evidence = pinEvidence(child, path);
  } catch (e) {
    if (!(e instanceof ToolError)) throw e;
  }
  const entries = keys.map((name) => {
    const pin = pins.get(name);
    const label = labels.get(name);
    const status = !pin
      ? "missing-parent-pin"
      : !label
        ? "missing-child-label"
        : pin.direction !== label.direction
          ? "direction-mismatch"
          : "bound";
    const matches = label && status === "bound" && !/[{}[\]$]/.test(name) ? evidence?.(label.node) : undefined;
    return {
      parentPin: pin ? { name, uuid: pin.uuid, direction: pin.direction } : null,
      childLabel: label ? { name, uuid: label.uuid, shape: label.direction } : null,
      status,
      childPins: matches?.length ? matches : null,
      mapping: matches?.length ? "direct-or-one-wire" : "unknown",
    };
  });
  if ((await captureDesignRevisionFromDirectory(dir)).revisionId !== revision.revisionId)
    fail("design changed during inspection");
  return {
    scope: "saved-sheet-interface",
    revisionId: revision.revisionId,
    symbolInstancePath: path,
    names,
    sources,
    entries,
  };
}
