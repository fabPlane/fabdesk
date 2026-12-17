import { shape, type Point } from "./cam-geometry";

// KiCad's separate metric decimal Excellon exports, including routed straight slots.
export function readDrills(text: string) {
  const tools = new Map<string, number>();
  const holes = [];
  let diameter = 0,
    start: Point | undefined;
  if (!/^METRIC\s*$/m.test(text) || !/^M30\s*$/m.test(text) || !/^G90\s*$/m.test(text))
    throw Error("Expected complete metric absolute drill file");
  for (const line of text.split(/\r?\n/).map((l) => l.trim())) {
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
    const xy = /^(G00|G01)?X(-?\d+(?:\.\d*)?)Y(-?\d+(?:\.\d*)?)$/.exec(line);
    if (!xy || !(diameter > 0)) throw Error("Unsupported drill command or undefined tool");
    const pt: Point = [Number(xy[2]), Number(xy[3])];
    if (xy[1] === "G00") {
      start = pt;
      continue;
    }
    if ((xy[1] === "G01") !== !!start) throw Error("Invalid slot routing");
    holes.push(shape(start ? [start, pt] : [pt], diameter / 2));
    if (start) start = pt;
  }
  return holes;
}
