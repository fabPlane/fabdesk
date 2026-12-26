import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  captureDesignRevisionFromDirectory as capture,
  diffDesignRevisions,
  type DesignRevision,
  type PcbFootprintAssignment,
  type DesignSourceFile,
} from "./design-revision";
import { childBlocks, closeOf, quoted, type SexprBlock } from "./sexpr";

export interface Scope {
  baseline: string;
  refs: string[];
  nets: string[];
}

function check(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}

// Capture is intentionally tolerant for rendering. Reject partial parses before
// using its maps (which can otherwise collapse duplicate keys or skip objects).
function fields(body: string) {
  const blocks = childBlocks(body);
  const head = body.slice(1, blocks[0]?.start ?? -1).trim();
  for (const [i, block] of blocks.entries()) {
    check(
      block.name && !body.slice(block.end, blocks[i + 1]?.start ?? -1).trim(),
      "Malformed native field",
    );
  }
  const all = (name: string) => blocks.filter((b) => b.name === name);
  function one(name: string, required = true) {
    const matches = all(name);
    check(matches.length === 1 || (!required && !matches.length), "Missing or duplicate " + name);
    return matches[0]?.body ?? "";
  }
  function supported(names: string) {
    const known = new Set(names.split(" "));
    for (const block of blocks) check(known.has(block.name), "Unsupported field: " + block.name);
  }
  function numbers(name: string, count = 2, positive = false, raw = one(name)) {
    const values = raw.slice(1, -1).trim().split(/\s+/).slice(1);
    check(
      (values.length === count || (name === "at" && values.length === 3)) &&
        values.every(
          (v) => /^-?\d+(?:\.\d+)?$/.test(v) && Number.isFinite(+v) && (!positive || +v > 0),
        ),
      "Invalid " + name,
    );
    return values.map(Number);
  }
  return { head, blocks, all, one, numbers, supported };
}

async function source(dir: string, file: DesignSourceFile, root: string) {
  const bytes = await readFile(join(dir, file.path));
  check(
    createHash("sha256").update(bytes).digest("hex") === file.sha256,
    "Source changed during capture",
  );
  const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
  check(
    !body.includes("\0") && body.startsWith("(") && closeOf(body, 0) === body.length,
    "Malformed " + file.path,
  );
  const data = fields(body);
  check(
    data.head === root && /^\(version\s+\d+\)$/.test(data.one("version")),
    "Invalid " + file.path,
  );
  return data;
}

function validatePart(block: SexprBlock, ref: string, value: string | undefined) {
  const data = fields(block.body);
  if (block.name === "symbol" || data.one("at", false)) data.numbers("at");
  check(/^[^\s.?\\]+$/.test(ref) && value?.trim(), "Invalid reference or value: " + ref);
  for (const key of ["Reference", "Value"]) {
    const props = data.all("property").filter((p) => quoted(p.body) === key);
    const match =
      props.length === 1 &&
      /^property\s+"(?:Reference|Value)"\s+"([^"\\]+)"$/.exec(fields(props[0]!.body).head);
    check(
      match && match[1] === (key === "Reference" ? ref : value),
      "Invalid or duplicate " + key + " on " + ref,
    );
  }
  return data;
}

function unique(keys: string[], kind: string) {
  check(new Set(keys).size === keys.length, "Duplicate " + kind);
}

function netResolver(pcb: ReturnType<typeof fields>) {
  const codes = new Map<number, string>();
  for (const { body } of pcb.all("net")) {
    const m = /^\(net\s+(\d+)\s+"([^"\\]*)"\)$/.exec(body);
    check(m && Number.isSafeInteger(Number(m[1])), "Invalid net declaration");
    const code = Number(m[1]),
      name = m[2]!;
    check(
      !codes.has(code) && (code === 0 ? name === "" : !!name.trim()),
      "Duplicate or invalid net code",
    );
    codes.set(code, name);
  }
  unique([...codes.values()], "net name");
  return function netOf(data: ReturnType<typeof fields>, pad: boolean) {
    const raw = data.one("net", !pad);
    const alias = data.one("net_name", false);
    if (!raw && !alias) return undefined;
    const named = /^\(net\s+"([^"\\]+)"\)$/.exec(raw)?.[1];
    if (named?.trim()) {
      check(!codes.size && !alias, "Mixed named and numbered net syntax");
      return named;
    }
    const m = /^\(net\s+(\d+)(?:\s+"([^"\\]*)")?\)$/.exec(raw);
    // Empty string is reserved for explicit unassigned copper, never an allowlist key.
    if (!pad && m?.[1] === "0" && !m[2] && (!alias || /^\(net_name\s+""\)$/.test(alias))) return "";
    const name = m && codes.get(Number(m[1]));
    check(
      m && name && (!pad || m[2]) && (m[2] ?? name) === name && (!alias || quoted(alias) === name),
      "Unresolved or conflicting net: " + raw,
    );
    return name;
  };
}

function nativeGroup(body: string, name: string, allowed: string) {
  const group = fields(body);
  check(group.head === name && group.blocks.length, "Invalid " + name);
  group.supported(allowed);
  return group;
}

function padMetadata(pad: ReturnType<typeof fields>) {
  const drops = pad.one("teardrops", false);
  if (drops) {
    const flags = ["curved_edges", "enabled", "allow_two_segments", "prefer_zone_connections"];
    const group = nativeGroup(
      drops,
      "teardrops",
      "best_length_ratio max_length best_width_ratio max_width filter_ratio " + flags.join(" "),
    );
    for (const { name } of group.blocks) {
      if (flags.includes(name))
        check(/^\(\w+\s+(yes|no)\)$/.test(group.one(name)), "Invalid " + name);
      else check(group.numbers(name, 1)[0]! >= 0, "Invalid " + name);
    }
  }
  validateSides(pad, "tenting");
}

function validateSides(item: ReturnType<typeof fields>, key: string, isVia = false) {
  const raw = item.one(key, false);
  if (!raw) return;
  // Legacy vias list only the tented sides, without nested yes/no values.
  if (
    isVia &&
    key === "tenting" &&
    /^\(tenting\s+(front(?:\s+back)?|back(?:\s+front)?)\s*\)$/.test(raw)
  )
    return;
  const sides = nativeGroup(raw, key, "front back");
  if (isVia) check(sides.blocks.length === 2, "Incomplete " + key);
  for (const { name } of sides.blocks)
    check(/^\((front|back)\s+(none|yes|no)\)$/.test(sides.one(name)), "Invalid " + key);
}

function viaMetadata(item: ReturnType<typeof fields>) {
  for (const key of ["capping", "filling"]) {
    const raw = item.one(key, false);
    if (raw) check(/^\((capping|filling)\s+(none|yes|no)\)$/.test(raw), "Invalid " + key);
  }
  for (const key of ["covering", "plugging", "tenting"]) validateSides(item, key, true);
  const connections = item.one("zone_layer_connections", false);
  if (connections) {
    const layers = connections.slice(1, -1).trim().split(/\s+/).slice(1);
    check(
      layers.length && layers.every((l) => /^"(F|B|In([1-9]|[12]\d|30))\.Cu"$/.test(l)),
      "Invalid via zone layers",
    );
    unique(layers, "via zone layer");
  }
}

function customGeometry(pad: ReturnType<typeof fields>) {
  const options = nativeGroup(pad.one("options"), "options", "clearance anchor");
  check(
    /^\(clearance\s+outline\)$/.test(options.one("clearance")) &&
      /^\(anchor\s+(rect|circle)\)$/.test(options.one("anchor")),
    "Invalid custom pad options",
  );
  const shapes = nativeGroup(
    pad.one("primitives"),
    "primitives",
    "gr_poly gr_circle gr_rect gr_arc",
  );
  for (const { name, body } of shapes.blocks) {
    const coords =
      name === "gr_circle"
        ? "center end"
        : name === "gr_arc"
          ? "start mid end"
          : name === "gr_rect"
            ? "start end"
            : "pts";
    const shape = nativeGroup(body, name, coords + (name === "gr_arc" ? " width" : " width fill"));
    check(shape.numbers("width", 1)[0]! >= 0, "Invalid primitive width");
    if (name !== "gr_arc") check(/^\(fill\s+(yes|no)\)$/.test(shape.one("fill")), "Invalid fill");
    if (coords === "pts") {
      const points = nativeGroup(shape.one("pts"), "pts", "xy");
      check(points.blocks.length >= 3, "Invalid custom polygon");
      for (const point of points.blocks) points.numbers("xy", 2, false, point.body);
    } else {
      for (const key of coords.split(" ")) shape.numbers(key);
    }
  }
}

// parsePad skips every empty pin, including plated and surface-mount pads.
// Walk physical pads in file order, advancing the native index only for numbered pads.
function padGeometry(
  part: ReturnType<typeof fields>,
  c: PcbFootprintAssignment,
  netOf: ReturnType<typeof netResolver>,
) {
  const rawPads = part.all("pad");
  const capturedPads = c.pads ?? [];
  const assignments = new Map<string, string | undefined>();
  let index = 0;
  const geometry = rawPads.map(({ body }) => {
    const pad = fields(body);
    const custom = /\scustom$/.test(pad.head);
    if (custom) check(/\s(smd|connect)\s+custom$/.test(pad.head), "Invalid custom pad type");
    pad.supported(
      "at size drill layers net uuid tstamp pinfunction pintype roundrect_rratio solder_mask_margin solder_paste_margin solder_paste_margin_ratio clearance zone_connect thermal_bridge_angle thermal_bridge_width thermal_gap remove_unused_layers keep_end_layers teardrops tenting" +
        (custom ? " options primitives" : ""),
    );
    unique(
      pad.blocks.map((b) => b.name),
      "pad field",
    );
    padMetadata(pad);
    if (custom) {
      check(!pad.all("drill").length, "Drilled custom surface pad");
      customGeometry(pad);
    }
    const hole = /^pad\s+""\s+(?:npth|np_thru_hole)\s+(circle|oval)$/.test(pad.head);
    const net = netOf(pad, true);
    if (
      hole ||
      /^pad\s+""\s+(thru_hole\s+circle|smd\s+(circle|rect|roundrect|custom))$/.test(pad.head)
    ) {
      check(net === undefined, "Anonymous pad with net on " + c.ref);
      if (!hole) {
        pad.one("at");
        if (/\sroundrect$/.test(pad.head)) {
          const ratio = pad.numbers("roundrect_rratio", 1)[0]!;
          check(ratio >= 0 && ratio <= 0.5, "Invalid corner ratio");
        }
        check(
          !pad.all("pinfunction").length && !pad.all("pintype").length,
          "Anonymous logical pin",
        );
        check(!/\ssmd\s/.test(pad.head) || !pad.all("drill").length, "Drilled SMD pad");
        check(/^\(layers(?:\s+"[^"\\\s]+")+\)$/.test(pad.one("layers")), "Invalid pad layers");
      }
    } else {
      const logical = capturedPads[index++];
      check(
        /^pad\s+"[^"\\\s]+"\s+(smd|thru_hole|connect)\s+(rect|circle|oval|roundrect|trapezoid|custom)$/.test(
          pad.head,
        ) &&
          logical &&
          logical.pin === quoted(body) &&
          logical.net === net,
        "Invalid pad on " + c.ref,
      );
      check(
        !assignments.has(logical.pin) || assignments.get(logical.pin) === logical.net,
        "Conflicting pad assignment on " + c.ref + "." + logical.pin,
      );
      assignments.set(logical.pin, logical.net);
    }
    check(quoted(pad.one("layers")), "Missing pad layers");
    if (pad.one("at", false)) pad.numbers("at");
    pad.numbers("size", 2, true);
    const drill = pad.one("drill", hole || /\sthru_hole\s/.test(pad.head));
    if (drill) {
      const bore = fields(drill);
      bore.supported("offset");
      const oval = /^drill\s+oval\s/.test(bore.head);
      const dimensions = oval ? bore.head.replace(/\s+oval\s+/, " ") : bore.head;
      bore.numbers("drill", oval ? 2 : 1, true, "(" + dimensions + ")");
      if (bore.one("offset", false)) bore.numbers("offset");
    }
    return [pad.head, ...pad.blocks.filter((b) => b.name !== "net").map((b) => b.body)];
  });
  check(index === capturedPads.length, "Incomplete pad capture on " + c.ref);
  return JSON.stringify(geometry);
}

async function inspect(dir: string, rev: DesignRevision) {
  const boards = rev.sourceFiles.filter((f) => f.kind === "pcb");
  const sheets = rev.sourceFiles.filter((f) => f.kind === "schematic");
  check(boards.length === 1, "Expected exactly one PCB");
  const sch = rev.schematicIntent;
  check(
    sheets.length <= 1 && !sch.ambiguities.length,
    "Ambiguous schematic or unsupported hierarchy",
  );
  if (sheets[0]) {
    const sheet = await source(dir, sheets[0], "kicad_sch");
    sheet.supported(
      "version generator generator_version uuid paper title_block lib_symbols symbol wire bus bus_entry junction no_connect label global_label hierarchical_label sheet_instances symbol_instances text text_box polyline rectangle circle arc image group netclass_flag",
    );
    const symbols = sheet.all("symbol");
    check(
      !sheet.all("sheet").length && symbols.length && symbols.length === sch.components.length,
      "Incomplete schematic capture",
    );
    unique(
      sch.components.map((c) => c.ref),
      "schematic reference",
    );
    sch.components.forEach((c, i) => {
      const data = validatePart(symbols[i]!, c.ref, c.value);
      check(
        c.libId &&
          data.one("lib_id") &&
          data.all("property").filter((p) => quoted(p.body) === "Footprint").length <= 1,
        "Invalid schematic symbol " + c.ref,
      );
    });
  }

  const pcb = await source(dir, boards[0]!, "kicad_pcb");
  pcb.supported(
    "version generator generator_version general paper title_block layers setup property net footprint segment arc via zone gr_line gr_arc gr_circle gr_rect gr_poly gr_curve gr_text gr_text_box dimension group image generated constraint embedded_fonts embedded_files",
  );
  const netOf = netResolver(pcb);

  const { components } = rev.pcbAssignments;
  const parts = pcb.all("footprint");
  check(parts.length && parts.length === components.length, "Incomplete PCB footprint capture");
  unique(
    components.map((c) => c.ref),
    "PCB reference",
  );
  unique(
    components.flatMap((c) => (c.uuid ? [c.uuid] : [])),
    "footprint identity",
  );
  const pads = new Map<string, string>();
  const opaque = pcb.blocks
    .filter((b) => !["footprint", "net", "segment", "arc", "via", "zone"].includes(b.name))
    .map((b) => b.body);
  opaque.push(...pcb.all("net").map((b) => b.body));
  components.forEach((c, i) => {
    const part = validatePart(parts[i]!, c.ref, c.value);
    const transform = part.one("transform", false);
    if (transform) {
      const placement = fields(transform);
      placement.supported("translate rotate scale");
      placement.numbers("translate");
      const angle = placement.one("rotate", false) ? placement.numbers("rotate", 1)[0] : 0;
      check(c.rotation === angle, "Unresolved rotation on " + c.ref);
      const scale = placement.one("scale", false);
      check(
        !part.all("at").length &&
          placement.head === "transform" &&
          (!scale || /^\(scale\s+1\s+1\)$/.test(scale)),
        "Unsupported transform on " + c.ref,
      );
    }
    // Without direct placement the parser can accidentally pick a child property's at.
    const placed = !!transform || !!part.all("at").length;
    check(
      placed
        ? Number.isFinite(c.x) && Number.isFinite(c.y) && Number.isFinite(c.rotation)
        : c.x === undefined && c.y === undefined,
      "Unresolved placement on " + c.ref,
    );
    check(
      /^footprint\s+"[^"\\]+"$/.test(part.head) &&
        c.footprint &&
        /^\(layer\s+"[FB]\.Cu"\)$/.test(part.one("layer")) &&
        !part.all("zone").length,
      "Unsupported footprint " + c.ref,
    );
    unique(
      part.all("property").map((p) => quoted(p.body) ?? ""),
      "footprint property",
    );
    part.one("uuid", false);
    part.one("tstamp", false);
    pads.set(c.ref, padGeometry(part, c, netOf));
    // Preserve unsupported fields so an allowed edit cannot hide another change.
    const rest = part.blocks
      .filter((b) => !["at", "transform", "pad", "layer"].includes(b.name))
      .map((b) =>
        b.name === "property" && quoted(b.body) === "Value"
          ? childBlocks(b.body).map((p) => p.body)
          : b.body,
      );
    opaque.push(JSON.stringify([c.ref, placed, rest]));
  });

  return { pads, opaque, copper: copperRecords(pcb, rev, netOf) };
}

function copperRecords(
  pcb: ReturnType<typeof fields>,
  rev: DesignRevision,
  netOf: ReturnType<typeof netResolver>,
) {
  // Compare complete copper records, including multiplicity and fields the
  // rendering diff rounds or omits (e.g. via layers and filled polygons).
  const copper = new Map<string, string[]>();
  const physical = rev.physicalCopper;
  check(
    pcb.all("segment").length + pcb.all("arc").length === physical.tracks.length &&
      pcb.all("via").length === physical.vias.length &&
      pcb.all("zone").length === physical.zones.length,
    "Incomplete copper capture",
  );
  let track = 0;
  for (const kind of ["segment", "arc", "via", "zone"]) {
    for (const [index, { body }] of pcb.all(kind).entries()) {
      const item = fields(body);
      check(item.head === kind, "Unsupported " + kind);
      const rawNet = netOf(item, false);
      const captured =
        kind === "via"
          ? physical.vias[index]
          : kind === "zone"
            ? physical.zones[index]
            : physical.tracks[track++];
      check(
        rawNet !== undefined && captured && (captured.net ?? "") === rawNet,
        "Unresolved copper net",
      );
      const net = captured.net ?? "";
      if (kind === "via") {
        item.supported(
          "at size drill layers net uuid tstamp locked remove_unused_layers keep_end_layers free tenting capping filling covering plugging zone_layer_connections",
        );
        viaMetadata(item);
        item.numbers("at");
        item.numbers("size", 1, true);
        item.numbers("drill", 1, true);
        check(quoted(item.one("layers")), "Missing via layers");
      } else if (kind === "zone") {
        item.supported(
          "net net_name layer layers uuid tstamp name hatch priority connect_pads min_thickness filled_areas_thickness fill polygon filled_polygon locked keepout placement attr",
        );
        const attr = item.one("attr", false);
        if (attr) {
          const group = nativeGroup(attr, "attr", "teardrop");
          const drop = nativeGroup(group.one("teardrop"), "teardrop", "type");
          check(net && /^\(type\s+padvia\s*\)$/.test(drop.one("type")), "Invalid zone teardrop");
        }
        const placement = item.one("placement", false);
        if (placement) {
          const rule = nativeGroup(placement, "placement", "enabled sheetname component_class");
          check(
            !net &&
              rule.blocks.length === 2 &&
              /^\(enabled\s+(yes|no)\)$/.test(rule.one("enabled")) &&
              /^\((sheetname|component_class)\s+"[^"\\]*"\)$/.test(
                rule.one("sheetname", false) || rule.one("component_class"),
              ),
            "Invalid zone placement",
          );
        }
        check(quoted(item.one("layer", false) || item.one("layers")), "Missing zone layer");
        const polygon = fields(fields(item.one("polygon")).one("pts"));
        const points = polygon.all("xy");
        check(points.length >= 3, "Invalid zone polygon");
        for (const p of points) polygon.numbers("xy", 2, false, p.body);
      } else {
        item.supported(
          "start end width layer net uuid tstamp locked" + (kind === "arc" ? " mid" : ""),
        );
        item.numbers("start");
        item.numbers("end");
        if (kind === "arc") item.numbers("mid");
        item.numbers("width", 1, true);
        check(quoted(item.one("layer")), "Missing copper layer");
      }
      const records = copper.get(net) ?? [];
      records.push(body);
      copper.set(net, records);
    }
  }
  return copper;
}

export async function guard(beforeDir: string, afterDir: string, scope: Scope) {
  const before = await capture(beforeDir);
  const after = await capture(afterDir);
  const unverified: string[] = [];
  const violations: string[] = [];
  const changes: Array<{
    kind: "electrical" | "movement" | "copper";
    detail: string;
    allowed: boolean;
  }> = [];
  const coverage =
    "Saved PCB assignments and copper. " +
    (before.schematicIntent.present || after.schematicIntent.present
      ? "Schematic component diff only. "
      : "No schematic captured. ") +
    "Schematic connectivity unavailable. No parity, safety or DRC check.";
  function record(
    kind: (typeof changes)[number]["kind"],
    detail: string,
    ref?: string,
    net?: string,
  ) {
    const allowed =
      (ref === undefined || scope.refs.includes(ref)) &&
      (net === undefined || scope.nets.includes(net));
    changes.push({ kind, detail, allowed });
    if (!allowed) violations.push(detail);
  }

  try {
    check(scope.baseline === before.revisionId, "Expected baseline does not match before revision");
    const left = await inspect(beforeDir, before);
    const right = await inspect(afterDir, after);
    const {
      pcbBoardDiff: pcb,
      schematicIntent: sch,
      sourceFiles,
    } = diffDesignRevisions(before, after, { moveToleranceMm: 0, rotationToleranceDeg: 0 });
    for (const file of [
      ...sourceFiles.added,
      ...sourceFiles.removed,
      ...sourceFiles.changed.map((f) => f.after),
    ]) {
      if (file.kind === "schematic")
        unverified.push("Schematic changed without verified connectivity: " + file.path);
      else if (file.kind !== "pcb") unverified.push("Unverified source change: " + file.path);
    }
    if (sourceFiles.added.some((f) => f.kind === "pcb")) unverified.push("PCB path changed");
    if (JSON.stringify(left.opaque) !== JSON.stringify(right.opaque))
      unverified.push("Unsupported board or footprint fields changed");
    for (const { ref } of [...pcb.components.added, ...pcb.components.removed]) {
      record("electrical", "PCB component added or removed: " + ref, ref);
    }
    for (const { ref, reasons } of pcb.components.changed) {
      for (const reason of reasons) {
        if (reason === "pads") continue;
        record(
          reason === "moved" || reason === "rotated" ? "movement" : "electrical",
          "PCB " + ref + " " + reason,
          ref,
        );
      }
    }
    for (const [ref, pads] of left.pads) {
      if (right.pads.has(ref) && right.pads.get(ref) !== pads)
        record("electrical", "PCB " + ref + " pads", ref);
    }
    for (const net of [...pcb.nets.added, ...pcb.nets.removed]) {
      unverified.push("PCB net added or removed: " + net.name);
      for (const { ref, pin } of net.nodes)
        record("electrical", net.name + " endpoint " + ref + "." + pin, ref, net.name);
    }
    for (const net of pcb.nets.changed) {
      for (const [sign, nodes] of [
        ["+", net.addedNodes],
        ["-", net.removedNodes],
      ] as const) {
        for (const { ref, pin } of nodes)
          record("electrical", net.name + " " + sign + ref + "." + pin, ref, net.name);
      }
    }
    for (const net of new Set([...left.copper.keys(), ...right.copper.keys()])) {
      if (
        JSON.stringify(left.copper.get(net)?.sort()) !==
        JSON.stringify(right.copper.get(net)?.sort())
      ) {
        if (!net) unverified.push("Unassigned copper or keepout changed");
        else record("copper", "Copper on " + net, undefined, net);
      }
    }
    for (const { ref } of [...sch.addedComponents, ...sch.removedComponents])
      record("electrical", "Schematic component added or removed: " + ref, ref);
    for (const { ref, before: a, after: b } of sch.changedComponents) {
      for (const key of ["value", "footprint", "libId", "schX", "schY", "schRotation"] as const) {
        if (a[key] !== b[key])
          record(
            key.startsWith("sch") ? "movement" : "electrical",
            "Schematic " + ref + " " + key,
            ref,
          );
      }
    }
    if (before.revisionId !== after.revisionId && !changes.length && !unverified.length)
      unverified.push("Source bytes changed without a recognized design change");
    for (const ref of scope.refs)
      if (!left.pads.has(ref) && !right.pads.has(ref))
        unverified.push("Unknown PCB reference: " + ref);
    for (const name of scope.nets)
      if (![before, after].some((r) => r.pcbAssignments.nets.some((n) => n.name === name)))
        unverified.push("Unknown PCB net: " + name);
  } catch (error) {
    unverified.push(String(error));
  }
  for (const [dir, rev] of [
    [beforeDir, before],
    [afterDir, after],
  ] as const) {
    if ((await capture(dir)).revisionId !== rev.revisionId)
      unverified.push("Sources changed during comparison: " + dir);
  }
  const binding = (rev: DesignRevision) => ({
    revisionId: rev.revisionId,
    sourceFiles: rev.sourceFiles,
  });
  return {
    status: unverified.length ? "unverified" : violations.length ? "fail" : "pass",
    scope,
    before: binding(before),
    after: binding(after),
    coverage,
    changes,
    violations,
    unverified,
  };
}
