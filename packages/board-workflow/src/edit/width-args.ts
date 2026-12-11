/** KRT's per-net width overlay; pair stages retain their own width and gap. No project class is rewritten. */
export function krtWidthArgs(
  args: string[],
  floors: Record<string, number>,
  rules: Record<string, number>,
): string[] {
  const entries = Object.entries(floors);
  if (!entries.length) return args;
  const { rest: out, global, patterns, widths } = parseKrtWidths(args);
  // KRT interprets these names as fnmatch patterns. Escape metacharacters for an exact net selector.
  const exact = (net: string) => net.replace(/[\[?*]/g, (c) => (c === "[" ? "[[]" : `[${c}]`));
  const exactPatterns: string[] = [],
    exactWidths: string[] = [];
  for (const [net, floor] of entries) {
    const match = patterns.findIndex((p) => krtPatternMatches(p, net));
    const existing = Number(widths[match] ?? 0);
    exactPatterns.push(exact(net));
    exactWidths.push(
      String(
        Math.max(
          floor,
          rules[net] ?? 0,
          Number.isNaN(global) ? 0 : global,
          Number.isNaN(existing) ? 0 : existing,
        ),
      ),
    );
  }
  const end = out.indexOf("--");
  // argparse nargs='*' consumes exactly ONE value in --flag=value form, so
  // a combined selector array cannot use equals for a dash-leading member.
  // Escape the leading dash as a literal fnmatch class instead. Widths can
  // use leading whitespace (accepted by Python float) for the same reason.
  const selectors = [...exactPatterns, ...patterns].map((p) =>
    p.startsWith("-") ? "[-]" + p.slice(1) : p,
  );
  const values = [...exactWidths, ...widths].map((w) => (w.startsWith("-") ? " " + w : w));
  const overlay = ["--power-nets", ...selectors, "--power-nets-widths", ...values];
  out.splice(end < 0 ? out.length : end, 0, ...overlay);
  return out;
}

/** Parse KRT argparse store options: equals takes one value; repeated occurrences replace.
 * Unique long-option abbreviations are accepted by argparse. --track-w and
 * --power-nets- are the shortest unambiguous prefixes in KRT's option inventory.
 * Other options remain in order for KRT to parse, including its positional terminator.
 */
function parseKrtWidths(args: string[]) {
  const rest: string[] = [];
  let global = 0,
    hasGlobal = false,
    patterns: string[] = [],
    widths: string[] = [];
  // cli_nets.pin_dash_digit_values replaces argparse's negative-number
  // matcher with ^-\d, including rail names such as -12V (but not -.5).
  // argparse also treats unknown option words containing a space as values;
  // known short options are recognized before that fallback.
  const isOption = (s: string) =>
    s !== "-" &&
    s.startsWith("-") &&
    !/^-\p{Decimal_Number}/u.test(s) &&
    (!s.includes(" ") || /^-[hlnOCodv]/.test(s));
  // Python float accepts digit separators and signed inf/nan, unlike Number.
  const numericWidth = (value: string, flag: string) => {
    const raw = value.trim();
    if (/^[+-]?(?:inf(?:inity)?|nan)$/i.test(raw))
      return /nan/i.test(raw) ? NaN : raw.startsWith("-") ? -Infinity : Infinity;
    if (
      !/^[+-]?(?:[0-9](?:_?[0-9])*(?:\.(?:[0-9](?:_?[0-9])*)?)?|\.[0-9](?:_?[0-9])*)(?:[eE][+-]?[0-9](?:_?[0-9])*)?$/.test(
        raw,
      )
    )
      throw new Error(`${flag} requires numeric widths`);
    return Number(raw.replaceAll("_", ""));
  };
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--") {
      rest.push(...args.slice(i));
      break;
    }
    const eq = token.indexOf("=");
    const flag = eq < 0 ? token : token.slice(0, eq);
    const kind =
      flag.startsWith("--track-w") && "--track-width".startsWith(flag)
        ? "global"
        : flag === "--power-nets"
          ? "patterns"
          : flag.startsWith("--power-nets-") && "--power-nets-widths".startsWith(flag)
            ? "widths"
            : null;
    if (!kind) {
      rest.push(token);
      continue;
    }
    const values: string[] = [];
    if (eq >= 0) values.push(token.slice(eq + 1));
    else if (kind === "global") {
      if (args[i + 1] === undefined || isOption(args[i + 1]!))
        throw new Error(`${flag} requires a width`);
      values.push(args[++i]!);
    } else {
      while (i + 1 < args.length && !isOption(args[i + 1]!)) values.push(args[++i]!);
    }
    if (kind === "global") {
      global = numericWidth(values[0]!, flag);
      hasGlobal = true;
    } else if (kind === "patterns") patterns = values;
    else widths = values.map((v) => String(numericWidth(v, flag)));
  }
  if (patterns.length && widths.length && patterns.length !== widths.length)
    throw new Error("--power-nets and --power-nets-widths must have equal lengths");
  // KRT only applies overrides when BOTH optional arrays are nonempty.
  // Do not pair an ignored list with the preservation entries we add below.
  if (!patterns.length || !widths.length) {
    patterns = [];
    widths = [];
  }
  // Re-emit the effective global setting once; do not leave aliases that can override it.
  if (hasGlobal)
    rest.splice(
      rest.indexOf("--") < 0 ? rest.length : rest.indexOf("--"),
      0,
      ...(String(global).startsWith("-")
        ? [`--track-width=${global}`]
        : ["--track-width", String(global)]),
    );
  return { rest, global, patterns, widths };
}

/** Transient native constraints for engines which read KiCad rules instead of request overlays. */
export function widthRuleOverlay(perNet: Array<{ net: string; widthMm: number }>) {
  return perNet
    .map(({ net, widthMm }, i) => {
      // KiCad treats only the right operand as a wildcard; its lexer escapes apostrophes only.
      if(net.endsWith("\\")) throw new Error("Saved-width rule cannot represent a net ending in a backslash");
      const literal = `'${net.replace(/'/g,"\\'")}'`;
      return `(rule "fabdesk saved width ${i}" (condition ${JSON.stringify(`${literal} == A.NetName`)}) (constraint track_width (min ${widthMm}mm) (opt ${widthMm}mm)))\n`;
    })
    .join("");
}

/** Python fnmatchcase semantics used by KRT: *, ?, ranges, [!...] and literal brackets. */
export function krtPatternMatches(pattern: string, net: string): boolean {
  let re = "";
  const literal = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*") {
      re += "[\\s\\S]*";
      continue;
    }
    if (c === "?") {
      re += "[\\s\\S]";
      continue;
    }
    if (c !== "[") {
      re += literal(c);
      continue;
    }
    let j = i + 1;
    if (pattern[j] === "!") j++;
    if (pattern[j] === "]") j++;
    while (j < pattern.length && pattern[j] !== "]") j++;
    if (j === pattern.length) {
      re += "\\[";
      continue;
    }
    let stuff = pattern.slice(i + 1, j);
    i = j;
    // Remove descending ranges as Python does, instead of throwing a RegExp syntax error.
    if (stuff.includes("-")) {
      const chunks: string[] = [];
      let start = 0,
        k = stuff[0] === "!" ? 2 : 1;
      while (true) {
        k = stuff.indexOf("-", k);
        if (k < 0) break;
        chunks.push(stuff.slice(start, k));
        start = k + 1;
        k += 3;
      }
      const chunk = stuff.slice(start);
      if (chunk) chunks.push(chunk);
      else chunks[chunks.length - 1] += "-";
      for (let k = chunks.length - 1; k > 0; k--) {
        if (chunks[k - 1]!.at(-1)! > chunks[k]![0]!) {
          chunks[k - 1] = chunks[k - 1]!.slice(0, -1) + chunks[k]!.slice(1);
          chunks.splice(k, 1);
        }
      }
      stuff = chunks.map((c) => c.replace(/\\/g, "\\\\").replace(/-/g, "\\-")).join("-");
    } else stuff = stuff.replace(/\\/g, "\\\\");
    if (!stuff) re += "(?!)";
    else if (stuff === "!") re += "[\\s\\S]";
    else {
      if (stuff[0] === "!") stuff = "^" + stuff.slice(1);
      else if (stuff[0] === "^" || stuff[0] === "[") stuff = "\\" + stuff;
      // JS needs a literal leading ] escaped inside character classes.
      stuff = stuff.replace(/]/g, "\\]");
      re += `[${stuff}]`;
    }
  }
  return new RegExp(`^(?:${re})$(?![\\s\\S])`, "u").test(net);
}
