import { shape, type Point } from "./cam-geometry";

// KiCad's separate metric decimal Excellon exports, including routed (G00/G01) and G85 straight slots.
export function readDrills(text: string) {
  const tools = new Map<string, number>();
  const holes = [];
  let diameter = 0,
    start: Point | undefined;
  if (!/^METRIC\s*$/m.test(text) || !/^M30\s*$/m.test(text) || !/^G90\s*$/m.test(text))
    throw Error("Expected complete metric absolute drill file");
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    const lineNo = i + 1;
    if (!line || line.startsWith(";") || /^(M48|FMAT,2|METRIC|%|G90|G05|M15|M30|T0)$/.test(line))
      continue;
    const tool = /^T(\d+)(?:C([\d.]+))?$/.exec(line);
    if (tool) {
      if (tool[2]) tools.set(tool[1]!, Number(tool[2]));
      else diameter = tools.get(tool[1]!) ?? 0;
      continue;
    }
    if (line === "M16") {
      start = undefined;
      continue;
    }
    // Inline Excellon G85 straight slot (e.g. X60.68Y-57.875G85X60.68Y-58.475)
    const g85 = /^X(-?\d+(?:\.\d*)?)Y(-?\d+(?:\.\d*)?)G85X(-?\d+(?:\.\d*)?)Y(-?\d+(?:\.\d*)?)$/.exec(line);
    if (g85) {
      if (!(diameter > 0)) throw Error(`Undefined tool for G85 slot at line ${lineNo}: ${line}`);
      if (start) throw Error(`Unexpected G85 slot inside routed path at line ${lineNo}: ${line}`);
      const p1: Point = [Number(g85[1]), Number(g85[2])];
      const p2: Point = [Number(g85[3]), Number(g85[4])];
      holes.push(shape([p1, p2], diameter / 2));
      continue;
    }
    const xy = /^(G00|G01)?X(-?\d+(?:\.\d*)?)Y(-?\d+(?:\.\d*)?)$/.exec(line);
    if (!xy || !(diameter > 0)) {
      throw Error(`Unsupported drill command or undefined tool at line ${lineNo}: ${line}`);
    }
    const pt: Point = [Number(xy[2]), Number(xy[3])];
    if (xy[1] === "G00") {
      start = pt;
      continue;
    }
    if ((xy[1] === "G01") !== !!start) throw Error(`Invalid slot routing at line ${lineNo}: ${line}`);
    holes.push(shape(start ? [start, pt] : [pt], diameter / 2));
    if (start) start = pt;
  }
  return holes;
}
