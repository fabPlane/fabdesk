/**
 * A board family: one design described as blocks placed in slots, built into one ordinary fabdesk
 * project (`circuit.netlist.json`) per variant. See `docs/board-families.md`.
 */

/** Whether a block's pin numbers were checked against the part's symbol or datasheet. */
export type PinmapStatus = "verified" | "placeholder";

export interface PortDef {
  kind: "power" | "ground" | "signal";
  /** Logic level of a signal port, in volts. Ports joined on one family net must agree. */
  levelV?: number;
  note?: string;
}

/** A named set of ports that every option of a slot must offer, so options can replace each other. */
export interface InterfaceDef {
  id: string;
  ports: Readonly<Record<string, PortDef>>;
}

export interface BlockPart {
  /** Name inside the block; the board reference is allocated by the slot. */
  id: string;
  /** Reference prefix: `U`, `C`, `R`, `J`, `D`. */
  prefix: string;
  value: string;
  footprint: string;
  libSource: { lib: string; part: string };
  fields?: Readonly<Record<string, string>>;
  /** Position in millimetres, relative to the slot origin. */
  at: { x: number; y: number };
  /** Rotation in degrees, counter-clockwise as KiCad shows it. Default 0. */
  rotation?: number;
}

export interface BlockNet {
  /** Name inside the block. A net without `port` stays private to the block. */
  name: string;
  /** Port this net is exposed on; the family decides which board net it joins. */
  port?: string;
  nodes: ReadonlyArray<readonly [part: string, pin: string]>;
}

export interface BlockDef {
  id: string;
  version: string;
  title: string;
  /** Interface this block satisfies, when it is an option of an interchangeable slot. */
  implements?: string;
  ports: Readonly<Record<string, PortDef>>;
  /**
   * Ports the block declares, to satisfy its interface, but deliberately leaves unconnected.
   * Every other declared port must be wired by one of the block's nets.
   */
  unusedPorts?: ReadonlyArray<string>;
  parts: ReadonlyArray<BlockPart>;
  nets: ReadonlyArray<BlockNet>;
  pinmap: { status: PinmapStatus; source: string };
}

export interface SlotDef {
  /** References in this slot start here (`U201`, `C201`), so they never move when another slot changes. */
  refBase: number;
  /** Slot origin on the board, millimetres, top-left origin with +y down. */
  origin: { x: number; y: number };
  /**
   * Turns the whole block about the slot origin, counter-clockwise as KiCad shows it: part positions and
   * part rotations both follow. Lets one block serve any board edge.
   */
  rotation?: 0 | 90 | 180 | 270;
  /** Interface every option must implement. Omit for a slot with one fixed block. */
  interface?: string;
  options: Readonly<Record<string, BlockDef>>;
}

export interface VariantDef {
  title: string;
  /** Option per slot. Slots with a single option need no entry. */
  select: Readonly<Record<string, string>>;
  board?: { widthMm?: number; heightMm?: number };
}

export interface FamilyDef {
  id: string;
  title: string;
  interfaces: Readonly<Record<string, InterfaceDef>>;
  slots: Readonly<Record<string, SlotDef>>;
  /** Board nets: net name to the `slot.port` endpoints it joins. */
  nets: Readonly<Record<string, ReadonlyArray<string>>>;
  board: { widthMm: number; heightMm: number; copperLayers?: number };
  variants: Readonly<Record<string, VariantDef>>;
}

export interface FamilyIssue {
  severity: "error" | "warning";
  code:
    | "unknown_option"
    | "missing_selection"
    | "interface_mismatch"
    | "unbound_port"
    | "unwired_port"
    | "duplicate_ref"
    | "duplicate_endpoint"
    | "unknown_endpoint"
    | "level_mismatch"
    | "unknown_part"
    | "ref_overflow"
    | "placeholder_pinmap";
  variant: string;
  slot?: string;
  message: string;
}

export interface SlotLock {
  option: string;
  block: string;
  version: string;
  /** Hash of the block definition; a changed hash means every variant using it must be rebuilt. */
  hash: string;
  pinmap: PinmapStatus;
  refs: string[];
}

/** What a variant was built from. Compared with a later build to find stale variants. */
export interface VariantLock {
  schema: "fabdesk.board-family-lock/1";
  family: string;
  variant: string;
  slots: Record<string, SlotLock>;
  netlistSha256: string;
}

/** Pin number to name and electrical type, as a symbol library reports it. */
export type PinTable = Readonly<Record<string, { name: string; type: string }>>;
