import { createHash } from "node:crypto";
import type { NetlistComponent, NetlistFile, NetlistNet } from "@fabdesk/protocol";
import type { BlockDef, FamilyDef, FamilyIssue, SlotLock, VariantLock } from "./types";

export interface VariantBuild {
  variant: string;
  /** False when an error-level issue was found; the netlist is still returned for inspection. */
  ok: boolean;
  issues: FamilyIssue[];
  netlistFile: NetlistFile;
  lock: VariantLock;
}

/** Slots allocate references in blocks of this size (`refBase` .. `refBase + 99`). */
const REFS_PER_SLOT = 100;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** Content hash of a block: any change to parts, nets, ports or positions changes it. */
export function blockHash(block: BlockDef): string {
  return sha256(canonical(block));
}

const round3 = (v: number) => {
  const r = Math.round(v * 1000) / 1000;
  return r === 0 ? 0 : r; // no -0
};

/** Turn a block-local offset counter-clockwise on screen (the board frame has +y down). */
function rotateOffset(at: { x: number; y: number }, degrees: number): { x: number; y: number } {
  const radians = (degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return { x: at.x * cos + at.y * sin, y: -at.x * sin + at.y * cos };
}

/** Build one variant into a fabdesk netlist file, with the lock that records what it was built from. */
export function buildVariant(family: FamilyDef, variantId: string): VariantBuild {
  const variant = family.variants[variantId];
  if (!variant) throw new Error(`Family ${family.id} has no variant "${variantId}"`);
  const issues: FamilyIssue[] = [];
  const issue = (severity: FamilyIssue["severity"], code: FamilyIssue["code"], message: string, slot?: string) =>
    issues.push({ severity, code, variant: variantId, message, ...(slot ? { slot } : {}) });

  // Which block sits in each slot.
  const chosen = new Map<string, { option: string; block: BlockDef }>();
  for (const [slotId, slot] of Object.entries(family.slots)) {
    const optionIds = Object.keys(slot.options);
    const option = variant.select[slotId] ?? (optionIds.length === 1 ? optionIds[0] : undefined);
    if (option === undefined) {
      issue("error", "missing_selection", `Slot "${slotId}" has ${optionIds.length} options and the variant selects none`, slotId);
      continue;
    }
    const block = slot.options[option];
    if (!block) {
      issue("error", "unknown_option", `Slot "${slotId}" has no option "${option}"`, slotId);
      continue;
    }
    if (slot.interface) {
      const wanted = family.interfaces[slot.interface];
      const missing = Object.keys(wanted?.ports ?? {}).filter(port => !(port in block.ports));
      const extra = Object.keys(block.ports).filter(port => !(port in (wanted?.ports ?? {})));
      if (!wanted || block.implements !== slot.interface || missing.length || extra.length) {
        const detail = [
          block.implements !== slot.interface ? `implements "${block.implements ?? "nothing"}"` : "",
          missing.length ? `missing ports ${missing.join(", ")}` : "",
          extra.length ? `extra ports ${extra.join(", ")}` : "",
        ].filter(Boolean).join("; ");
        issue("error", "interface_mismatch", `Block "${block.id}" does not satisfy interface "${slot.interface}": ${detail}`, slotId);
      }
    }
    const wired = new Set(block.nets.flatMap(net => (net.port !== undefined && net.nodes.length ? [net.port] : [])));
    for (const port of Object.keys(block.ports)) {
      const unused = block.unusedPorts?.includes(port) ?? false;
      if (!wired.has(port) && !unused) {
        issue("error", "unwired_port", `Block "${block.id}" declares port "${port}" but no net of the block connects it; wire it or list it in unusedPorts`, slotId);
      } else if (wired.has(port) && unused) {
        issue("error", "unwired_port", `Block "${block.id}" lists port "${port}" in unusedPorts but also wires it`, slotId);
      }
    }
    if (block.pinmap.status === "placeholder") {
      issue("warning", "placeholder_pinmap", `Block "${block.id}" has placeholder pin numbers (${block.pinmap.source}); not buildable hardware yet`, slotId);
    }
    chosen.set(slotId, { option, block });
  }

  // Which board net each `slot.port` endpoint joins.
  const netOfEndpoint = new Map<string, string>();
  for (const [netName, endpoints] of Object.entries(family.nets)) {
    const levels = new Map<number, string[]>();
    for (const endpoint of endpoints) {
      const [slotId = "", port = ""] = endpoint.split(".");
      if (!(slotId in family.slots)) {
        issue("error", "unknown_endpoint", `Net "${netName}" names slot "${slotId}", which the family does not have`);
        continue;
      }
      if (netOfEndpoint.has(endpoint)) {
        issue("error", "duplicate_endpoint", `"${endpoint}" is on both "${netOfEndpoint.get(endpoint)}" and "${netName}"`, slotId);
        continue;
      }
      netOfEndpoint.set(endpoint, netName);
      const def = chosen.get(slotId)?.block.ports[port];
      if (chosen.has(slotId) && !def) {
        issue("error", "unknown_endpoint", `Net "${netName}" names "${endpoint}", but block "${chosen.get(slotId)!.block.id}" has no such port`, slotId);
      }
      if (def?.levelV !== undefined) levels.set(def.levelV, [...(levels.get(def.levelV) ?? []), endpoint]);
    }
    if (levels.size > 1) {
      const detail = [...levels].map(([v, eps]) => `${v} V: ${eps.join(", ")}`).join("; ");
      issue("error", "level_mismatch", `Net "${netName}" joins ports at different logic levels (${detail})`);
    }
  }

  // Emit components and nets slot by slot, in the family's slot order.
  const components: NetlistComponent[] = [];
  const placements: NonNullable<NonNullable<NetlistFile["board"]>["placements"]> = [];
  const nets = new Map<string, NetlistNet>();
  const slotLocks: Record<string, SlotLock> = {};
  const slotOfRef = new Map<string, string>();
  for (const [slotId, slot] of Object.entries(family.slots)) {
    const pick = chosen.get(slotId);
    if (!pick) continue;
    const { option, block } = pick;
    const counters = new Map<string, number>();
    const refOf = new Map<string, string>();
    for (const part of block.parts) {
      const n = counters.get(part.prefix) ?? 0;
      counters.set(part.prefix, n + 1);
      if (n + 1 >= REFS_PER_SLOT) issue("error", "ref_overflow", `Slot "${slotId}" has more than ${REFS_PER_SLOT - 1} "${part.prefix}" parts`, slotId);
      const ref = `${part.prefix}${slot.refBase + n + 1}`;
      const owner = slotOfRef.get(ref);
      if (owner !== undefined) {
        issue("error", "duplicate_ref", `Reference ${ref} is allocated in both slot "${owner}" and slot "${slotId}"; give the slots refBase values at least ${REFS_PER_SLOT} apart`, slotId);
      }
      slotOfRef.set(ref, slotId);
      refOf.set(part.id, ref);
      components.push({
        ref,
        value: part.value,
        footprint: part.footprint,
        libSource: part.libSource,
        fields: { ...part.fields, Family: family.id, Slot: slotId, Block: `${block.id}@${block.version}` },
      });
      const offset = rotateOffset(part.at, slot.rotation ?? 0);
      const rotationDeg = ((((slot.rotation ?? 0) + (part.rotation ?? 0)) % 360) + 360) % 360;
      placements.push({
        ref,
        position: { x: round3(slot.origin.x + offset.x), y: round3(slot.origin.y + offset.y) },
        ...(rotationDeg ? { rotationDeg } : {}),
      });
    }
    for (const net of block.nets) {
      let name = `/${slotId}/${net.name}`;
      if (net.port !== undefined) {
        const boardNet = netOfEndpoint.get(`${slotId}.${net.port}`);
        if (!(net.port in block.ports)) {
          issue("error", "unknown_endpoint", `Block "${block.id}" net "${net.name}" uses port "${net.port}", which it does not declare`, slotId);
        } else if (boardNet === undefined) {
          issue("error", "unbound_port", `Port "${slotId}.${net.port}" is wired inside block "${block.id}" but joins no family net`, slotId);
        } else {
          name = boardNet;
        }
      }
      const target = nets.get(name) ?? { name, nodes: [] };
      nets.set(name, target);
      for (const [partId, pin] of net.nodes) {
        const ref = refOf.get(partId);
        if (!ref) issue("error", "unknown_part", `Block "${block.id}" net "${net.name}" names part "${partId}", which it does not have`, slotId);
        else target.nodes.push({ ref, pin });
      }
    }
    slotLocks[slotId] = {
      option,
      block: block.id,
      version: block.version,
      hash: blockHash(block),
      pinmap: block.pinmap.status,
      refs: [...refOf.values()],
    };
  }

  const netlistFile: NetlistFile = {
    netlist: {
      components,
      nets: [...nets.values()],
      design: { source: `${family.id}/${variantId}`, tool: "@fabdesk/board-family" },
    },
    board: {
      widthMm: variant.board?.widthMm ?? family.board.widthMm,
      heightMm: variant.board?.heightMm ?? family.board.heightMm,
      ...(family.board.copperLayers !== undefined ? { copperLayers: family.board.copperLayers } : {}),
      placements,
    },
  };
  const lock: VariantLock = {
    schema: "fabdesk.board-family-lock/1",
    family: family.id,
    variant: variantId,
    slots: slotLocks,
    netlistSha256: sha256(canonical(netlistFile)),
  };
  return { variant: variantId, ok: !issues.some(i => i.severity === "error"), issues, netlistFile, lock };
}

/** Build every variant of the family, in the order the family lists them. */
export function buildFamily(family: FamilyDef): VariantBuild[] {
  return Object.keys(family.variants).map(variantId => buildVariant(family, variantId));
}

export interface StaleSlot {
  variant: string;
  slot: string;
  reason: "block_changed" | "option_changed" | "slot_added" | "slot_removed";
  from?: string;
  to?: string;
}

/**
 * Compare the locks saved with each variant's project against a fresh build: every slot whose block
 * changed since that variant was last built. One edit to a shared block reports every variant.
 */
export function staleSlots(previous: ReadonlyArray<VariantLock>, current: ReadonlyArray<VariantLock>): StaleSlot[] {
  const stale: StaleSlot[] = [];
  for (const now of current) {
    const before = previous.find(lock => lock.family === now.family && lock.variant === now.variant);
    if (!before) continue;
    for (const slot of new Set([...Object.keys(before.slots), ...Object.keys(now.slots)])) {
      const a = before.slots[slot];
      const b = now.slots[slot];
      if (!a && b) stale.push({ variant: now.variant, slot, reason: "slot_added", to: `${b.block}@${b.version}` });
      else if (a && !b) stale.push({ variant: now.variant, slot, reason: "slot_removed", from: `${a.block}@${a.version}` });
      else if (a && b && a.hash !== b.hash) {
        stale.push({
          variant: now.variant,
          slot,
          reason: a.block === b.block ? "block_changed" : "option_changed",
          from: `${a.block}@${a.version}`,
          to: `${b.block}@${b.version}`,
        });
      }
    }
  }
  return stale;
}
