import type { PinTable } from "./types";

export interface PinmapComparison {
  /** Same pin numbers, names and electrical types: a pure part-number swap. */
  identical: boolean;
  /** Same pin numbers with at most renamed pins: the footprint fits, the renames need an engineer's check. */
  footprintCompatible: boolean;
  renamed: { pin: string; from: string; to: string }[];
  retyped: { pin: string; name: string; from: string; to: string }[];
  onlyInFirst: string[];
  onlyInSecond: string[];
}

/** Compare two parts' pin tables to decide whether one can replace the other on the same footprint. */
export function comparePinmaps(first: PinTable, second: PinTable): PinmapComparison {
  const renamed: PinmapComparison["renamed"] = [];
  const retyped: PinmapComparison["retyped"] = [];
  const onlyInFirst: string[] = [];
  for (const [pin, a] of Object.entries(first)) {
    const b = second[pin];
    if (!b) {
      onlyInFirst.push(pin);
      continue;
    }
    if (a.name !== b.name) renamed.push({ pin, from: a.name, to: b.name });
    if (a.type !== b.type) retyped.push({ pin, name: b.name, from: a.type, to: b.type });
  }
  const onlyInSecond = Object.keys(second).filter(pin => !(pin in first));
  const sameNumbers = onlyInFirst.length === 0 && onlyInSecond.length === 0;
  return {
    identical: sameNumbers && renamed.length === 0 && retyped.length === 0,
    footprintCompatible: sameNumbers,
    renamed,
    retyped,
    onlyInFirst,
    onlyInSecond,
  };
}
