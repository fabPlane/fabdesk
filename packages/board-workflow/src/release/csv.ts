/** Small RFC 4180 reader/writer for the BOM, CPL and position files. */

export function parseCsv(text: string, requiredHeaders?: readonly string[]): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  // Opt in for external evidence. Generated release files retain the permissive reader.
  let closed = false;
  const t = text.replace(/^﻿/, "");
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (q) {
      if (c === '"') {
        if (t[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          q = false;
          closed = true;
        }
      } else cell += c;
    } else if (requiredHeaders && closed && !",\r\n".includes(c)) {
      throw new Error("Invalid CSV after closing quote");
    } else if (c === '"') {
      if (requiredHeaders && cell) throw new Error("Invalid CSV quote in unquoted field");
      q = true;
    } else if (c === ",") {
      closed = false;
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && t[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.length > 1 || row[0] !== "" || (requiredHeaders && closed)) rows.push(row);
      closed = false;
      row = [];
    } else cell += c;
  }
  if (cell !== "" || row.length || (requiredHeaders && closed)) {
    row.push(cell);
    rows.push(row);
  }
  const head = rows.shift() ?? [];
  if (requiredHeaders) {
    if (q) throw new Error("Unclosed CSV quote");
    if (head.some(h => !h.trim() || h !== h.trim()) || new Set(head).size !== head.length)
      throw new Error("Invalid or duplicate CSV header");
    for (const name of requiredHeaders)
      if (!head.includes(name)) throw new Error(`Missing CSV header ${name}`);
    rows.forEach((r, i) => {
      if (r.length !== head.length) throw new Error(`Invalid CSV field count at record ${i + 2}`);
    });
  }
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

const quote = (v: unknown): string => {
  const s = v === null || v === undefined ? "" : typeof v === "number" ? String(v) : Array.isArray(v) ? JSON.stringify(v) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(fields: readonly string[], rows: ReadonlyArray<Record<string, unknown> | readonly unknown[]>): string {
  const lines = [fields.map(quote).join(",")];
  for (const r of rows) lines.push((Array.isArray(r) ? (r as unknown[]) : fields.map((f) => (r as Record<string, unknown>)[f])).map(quote).join(","));
  return lines.join("\r\n") + "\r\n";
}

/** Python 3.12+ `sum()` of floats (Neumaier compensated), so means and RMS values agree with the oracle to the last bit. */
export function pySum(a: readonly number[]): number {
  let s = 0;
  let c = 0;
  for (const x of a) {
    const t = s + x;
    c += Math.abs(s) >= Math.abs(x) ? s - t + x : x - t + s;
    s = t;
  }
  return s + c;
}
