// Illustrative assembly geometry in millimetres, relative to socket pin 1.
// X right, Y down from the component side, Z above the carrier. Preview screening only; verify real hardware dimensions.
type Profile = Array<[radius: number, z: number]>;
export type Shape = {
  name: string;
  color: string;
  x: number;
  y: number;
  z: number;
  width: number;
  depth: number;
  height: number;
  round: boolean;
  profile?: Profile;
  radius?: number;
  text?: string;
};

const metal = "#abb4c0",
  tin = "#c9cdd2",
  dark = "#22252a",
  gold = "#e6ae45";
const mask = "#08664d",
  ink = "#f5f6ef",
  black = "#101217",
  ceramic = "#bc9364";
export function box(
  name: string,
  color: string,
  x: number,
  y: number,
  z: number,
  width: number,
  depth: number,
  height: number,
  radius = 0,
): Shape {
  return { name, color, x, y, z, width, depth, height, radius, round: false };
}
export function disk(
  name: string,
  color: string,
  x: number,
  y: number,
  z: number,
  d: number,
  h: number,
): Shape {
  return { ...box(name, color, x, y, z, d, d, h), round: true };
}
function label(text: string, x: number, y: number, z: number, height: number, color = ink): Shape {
  return { ...box("Markings", color, x, y, z, text.length * height * 0.75, height, 0.01), text };
}
function pads(parts: Shape[], x: number, y: number) {
  parts.push(
    box("Insulator", black, x, y, 8.4, 2.48, 2.48, 2.1, 0.32),
    disk("Plated pad", gold, x, y, 12.1, 1.77, 0.045),
    disk("Solder", tin, x, y, 12.145, 1.28, 0.23),
    box("Pin", gold, x, y, 12.35, 0.62, 0.62, 0.59, 0.06),
  );
}
function passive(parts: Shape[], x: number, y: number, w = 1.4, body = ceramic) {
  parts.push(box("SMD", body, x, y, 12.11, w, w * 0.55, 0.46, 0.07));
  for (const sign of [-1, 1])
    parts.push(box("End cap", tin, x + sign * w * 0.39, y, 12.1, w * 0.23, w * 0.56, 0.48, 0.05));
}
export function teensy() {
  const parts: Shape[] = [
    box("Teensy 4.1", mask, 7.62, 29.21, 10.5, 17.78, 60.96, 1.6, 0.38),
    box("MCU", dark, 7.62, 24, 12.11, 10, 10, 1.12, 0.22),
    disk("Pin 1", metal, 3.52, 20, 13.23, 0.48, 0.02),
    label("IMX RT1062", 7.62, 24.1, 13.25, 0.85, "#999e9d"),
    label("TEENSY 4.1", 7.62, 16.5, 12.14, 1.12),
    box("Flash", dark, 6.5, 34, 12.12, 5, 4, 0.94, 0.14),
    box("Program switch", metal, 7.62, 41.5, 12.1, 4.9, 3.55, 1.42, 0.35),
    disk("Button", ink, 7.62, 41.5, 13.52, 2.58, 0.93),
    label("PROG", 7.62, 44.34, 12.16, 0.75),
    box("Crystal", metal, 4, 12.6, 12.1, 3.55, 2.48, 0.89, 0.27),
    box("Regulator", dark, 10.2, 12.55, 12.1, 3.4, 3, 0.93, 0.12),
    box("Status LED", "#ed9b23", 12.3, 6.6, 12.12, 1.52, 0.86, 0.66, 0.1),
  ];
  for (let i = 0; i < 24; i++) for (const x of [0, 15.24]) pads(parts, x, i * 2.54);
  for (let i = 0; i < 5; i++) {
    const y = 4.2 + i * 2.54;
    parts.push(
      disk("USB host", gold, 1.86, y, 12.1, 1.3, 0.045),
      disk("Through hole", black, 1.86, y, 12.15, 0.8, 0.02),
    );
  }
  for (const y of [7.6, 9.45, 14.95, 17.98, 30.18, 37.62, 39.02]) {
    for (const x of [3.75, 6.24, 8.78, 11.35])
      passive(parts, x, y, 1.5, x > 9 || y === 7.6 ? dark : ceramic);
  }
  for (let i = 0; i < 4; i++)
    for (const x of [3.63, 9.37])
      parts.push(box("Flash lead", metal, x, 32.12 + i * 1.25, 12.1, 0.86, 0.44, 0.57));
  for (const x of [11.2, 13.05])
    for (let i = 0; i < 3; i++)
      parts.push(
        disk("Network pad", gold, x, 32 + i * 2, 12.1, 1.4, 0.04),
        disk("Bore", black, x, 32 + i * 2, 12.14, 0.81, 0.03),
      );
  for (const y of [40.6, 42.3])
    for (const x of [4.62, 10.62])
      parts.push(box("Switch lead", tin, x, y, 12.11, 1.11, 0.8, 0.49));
  // Folded metal shells with a recessed contact tongue, retention windows and anchor tabs.
  parts.push(
    box("Micro-USB", metal, 7.62, 1.5, 14.72, 7.82, 6.6, 0.24, 0.2),
    box("USB opening", black, 7.62, 1.48, 12.22, 7.53, 5.95, 2.5),
    box("Tongue", dark, 7.62, -0.79, 13.03, 5.7, 1.94, 0.55),
    box("Lower shell", metal, 7.62, 1.5, 12.1, 7.82, 6.6, 0.22),
    box("microSD", metal, 7.62, 52.68, 13.92, 12.36, 14.32, 0.26, 0.35),
    box("Card opening", black, 7.62, 52.4, 12.12, 12.02, 14.32, 1.8),
    box("Card guide", tin, 7.62, 59.58, 12.12, 12.36, 0.44, 0.2),
    label("MICRO SD", 7.62, 53.45, 14.21, 1.03, "#46494a"),
  );
  for (const s of [-1, 1]) {
    parts.push(
      box("USB wall", metal, 7.62 + s * 3.82, 1.5, 12.1, 0.25, 6.6, 2.8),
      box("USB latch", dark, 7.62 + s * 1.73, 0.76, 14.965, 1.04, 1.54, 0.02, 0.1),
      box("Card rail", tin, 7.62 + s * 6.12, 52.66, 12.1, 0.24, 14.28, 2.03),
      box("Spring slot", dark, 7.62 + s * 3.84, 49.5, 14.19, 1.18, 4.5, 0.03),
      box("Spring", tin, 7.62 + s * 3.84, 49.04, 14.23, 0.8, 3.62, 0.05),
      box("Latch cutout", dark, 7.62 + s * 4.37, 57.49, 14.19, 1.46, 1.82, 0.03, 0.18),
    );
    for (const y of [1.4, 4.11])
      parts.push(box("Anchor", tin, 7.62 + s * 4.22, y, 12.12, 0.85, 1.06, 0.46));
  }
  for (let i = -2; i <= 2; i++) {
    parts.push(
      box("USB contact", gold, 7.62 + i * 0.66, -0.88, 13.61, 0.39, 1.54, 0.08),
      box("USB tail", tin, 7.62 + i * 0.66, 5.14, 12.13, 0.38, 1.2, 0.28),
    );
  }
  return parts;
}

// Adafruit 3006 mono breakout. JP1 is along the left side when LRC is at the top.
export function amp() {
  const parts: Shape[] = [
    box("MAX98357A", "#38408c", 6.985, 7.62, 10.5, 19.05, 17.78, 1.6, 2.54),
    box("Amplifier", dark, 5.08, 7.62, 12.1, 3, 3, 0.83, 0.13),
    disk("Pin 1", tin, 4.08, 6.62, 12.93, 0.27, 0.02),
    label("MAX", 5.08, 7.62, 12.95, 0.66, metal),
    label("98357A", 6, 1.34, 12.14, 0.95),
    box("Speaker terminals", "#157db8", 12.95, 7.62, 12.1, 7.06, 7.45, 7.6, 0.34),
    box("Divider", "#074268", 12.95, 7.62, 19.71, 6.5, 0.16, 0.03),
  ];
  for (let i = 0; i < 7; i++) {
    pads(parts, 0, i * 2.54);
    parts.push(
      label(["LRC", "BCK", "DIN", "GAIN", "SD", "GND", "VIN"][i]!, 2.28, i * 2.54, 12.15, 0.7),
    );
  }
  for (const y of [1.27, 13.97])
    parts.push(
      disk("Mounting pad", gold, 13.97, y, 12.1, 3.75, 0.04),
      disk("Mounting hole", black, 13.97, y, 12.15, 2.55, 0.02),
    );
  for (const y of [5.87, 9.37]) {
    parts.push(
      disk("Recess", "#073450", 13.2, y, 19.7, 3.04, 0.09),
      disk("Screw", metal, 13.2, y, 19.79, 2.51, 0.31),
      box("Slot", dark, 13.2, y, 20.1, 2.38, 0.39, 0.04),
      box("Wire entry", black, 16.5, y, 13.42, 0.06, 2.46, 3.85),
      box("Clamp", gold, 16.57, y, 16.48, 0.06, 2.27, 0.48),
    );
  }
  for (let i = 0; i < 4; i++)
    for (const x of [3.5, 6.66])
      parts.push(box("QFN lead", tin, x, 6.86 + i * 0.5, 12.1, 0.47, 0.25, 0.2));
  for (const y of [3, 4.5, 10.7, 12.24, 14]) passive(parts, 5.58, y, 1.79);
  for (const y of [5.08, 10.16]) passive(parts, 8.06, y, 1.55, dark);
  return parts;
}

// Same Sky CLS0281MAE-L152 drawing, p.2. Nominal envelope only. Internal
// contours are illustrative and free leads are intentionally not routed.
export function referenceDriver() {
  const ring = (name: string, color: string, x: number, d: number, profile: Profile): Shape => ({
    ...disk(name, color, x, 0, 0, d, 5.2),
    profile,
  });
  const shapes = [
    disk("Magnet", metal, 0, 0, 0, 16, 1.7),
    disk("Basket", dark, 0, 0, 1.7, 25.2, 1.05),
    ring("Rim", tin, 0, 28, [
      [0, 2.7],
      [13.9, 2.7],
      [14, 2.8],
      [14, 5.1],
      [13.9, 5.2],
      [12.6, 5.2],
      [12.6, 4.8],
      [0, 4.8],
    ]),
    ring("Cloth", black, 0, 25.3, [
      [0, 4.82],
      [12.65, 4.82],
      [12.65, 5.02],
      [12.55, 5.08],
      // Shallow rolled cloth surround within the nominal 5.2 mm envelope.
      ...Array.from({ length: 25 }, (_, i): [number, number] => [
        12.45 - i * .18, 5.04 + .055 * Math.cos(i * Math.PI / 4),
      ]),
      [8, 5.02],
      [8, 4.9],
      [0, 4.9],
    ]),
    ring("Diaphragm", "#343840", 0, 16, [
      [8, 4.91],
      [7.6, 4.96],
      ...Array.from({ length: 14 }, (_, i): [number, number] => {
        const r = 7 - .5 * i;
        return [r, 5.2 - .0047 * r * r];
      }),
      [0, 5.2],
    ]),
    box("Adhesive", black, 0, 11, 5.08, 7, 4, 0.12, 0.4),
  ];
  for (const sign of [-1, 1]) {
    shapes.push(
      box("Bracket", tin, sign * 13, 0, 3.25, 2.9, 5, 0.6),
      ring("Mounting ear", tin, sign * 16, 5.6, [
        [1.5, 3.25],
        [2.8, 3.25],
        [2.8, 3.85],
        [1.5, 3.85],
        [1.5, 3.25],
      ]),
    );
  }
  return shapes;
}
export function speaker(d: number) {
  // Radius and elevation along the driver's cross section, in units of its outside radius.
  const r = d / 2;
  const spin = (name: string, color: string, profile: Profile): Shape => ({
    ...disk(name, color, 0, 0, 0, d, r * 0.46),
    profile: profile.map(([x, z]) => [x * r, z * r]),
  });
  return [
    spin("Basket", dark, [
      [0, 0],
      [0.62, 0],
      [0.65, 0.04],
      [0.65, 0.12],
      [0.94, 0.28],
      [0.94, 0.31],
    ]),
    spin("Rim", metal, [
      [0.94, 0.28],
      [0.99, 0.3],
      [1, 0.32],
      [1, 0.39],
      [0.99, 0.405],
      [0.935, 0.405],
      [0.928, 0.38],
      [0.928, 0.333],
    ]),
    spin("Gasket", black, [
      [0.93, 0.35],
      [0.93, 0.398],
      [0.895, 0.41],
      [0.858, 0.4],
      [0.848, 0.34],
    ]),
    spin(
      "Surround",
      "#34363c",
      Array.from({ length: 21 }, (_, i) => [
        0.777 + 0.089 * Math.cos((i * Math.PI) / 20),
        0.342 + 0.091 * Math.sin((i * Math.PI) / 20),
      ]),
    ),
    spin("Cone", "#474950", [
      [0.69, 0.345],
      [0.675, 0.35],
      [0.66, 0.34],
      [0.33, 0.2],
      [0.28, 0.18],
      [0, 0.18],
    ]),
    ...[0.42, 0.46, 0.5, 0.54, 0.58, 0.62].map((x) => {
      const z = 0.2 + (x - 0.33) * (0.14 / 0.33);
      return spin("Cone ribs", "#404248", [
        [x + 0.012, z + 0.005],
        [x + 0.006, z + 0.009],
        [x, z],
      ]);
    }),
    spin(
      "Dust cap",
      "#20232a",
      Array.from({ length: 21 }, (_, i) => [
        0.32 * Math.cos((i * Math.PI) / 40),
        0.2 + 0.135 * Math.sin((i * Math.PI) / 40),
      ]),
    ),
  ];
}

// A small single-stroke alphabet for the fixed silkscreen legends, in a 4 by 6 grid.
const glyphs: Record<string, string> = {
  A: "062046 1444",
  B: "060030414223034344353606",
  C: "401001051646",
  D: "06002041452606",
  E: "40000646 0333",
  G: "4010010516464323",
  I: "0040 2026 0646",
  K: "0006 400446",
  L: "000646",
  M: "0600234046",
  N: "06004640",
  O: "103041453616050110",
  P: "06003041423303",
  R: "06003041423303 2346",
  S: "40100102133344453606",
  T: "0040 2026",
  V: "002640",
  X: "0046 4006",
  Y: "002340 2326",
  "0": "103041453616050110",
  "1": "112026 1636",
  "2": "01103041420646",
  "3": "003041322334453606",
  "4": "300444 3036",
  "5": "4000033344453606",
  "6": "30100105163645443303",
  "7": "004016",
  "8": "103041423313020110 133344453616050413",
  "9": "43130201103041453616",
  ".": "2526",
};
type Geometry = { positions: number[]; normals: number[]; indices: number[] };
type Point = [number, number, number];
/** Batch repeated features (solder, pads, pins, print) into indexed meshes per material.
 * Profile points follow the outside of the surface from bottom to top then inwards. */
function surface(shapes: Shape[]): Geometry {
  const positions: number[] = [],
    normals: number[] = [],
    indices: number[] = [];
  for (const s of shapes) {
    const vertex = (x: number, h: number, y: number, n: Point) => {
      positions.push((x + s.x) / 1000, (h + s.z) / 1000, (y + s.y) / 1000);
      normals.push(...n);
    };
    if (s.text) {
      const unit = s.depth / 6;
      for (const [i, char] of [...s.text].entries()) {
        for (const path of (glyphs[char] ?? "").split(" ")) {
          for (let j = 2; j < path.length; j += 2) {
            const x = (i - s.text.length / 2) * 5.3 + 0.65 + Number(path[j - 2]),
              y = Number(path[j - 1]) - 3;
            const dx = Number(path[j]) - Number(path[j - 2]),
              dy = Number(path[j + 1]) - Number(path[j - 1]);
            const t = 0.38 / Math.hypot(dx, dy);
            const b = positions.length / 3;
            for (const end of [0, 1])
              for (const side of [-1, 1]) {
                const k = end + (end ? 1 : -1) * t * 0.55;
                vertex(
                  (x + k * dx - side * t * dy) * unit,
                  0,
                  (y + k * dy + side * t * dx) * unit,
                  [0, 1, 0],
                );
              }
            indices.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
          }
        }
      }
      continue;
    }
    const w = s.width / 2,
      d = s.depth / 2,
      h = s.height;
    const radius = s.round ? w : Math.min(s.radius || 0.08, w, d);
    const bevel = Math.min(0.075, h * 0.18, w * 0.13, d * 0.13);
    const count = s.round ? (s.profile ? 128 : w >= 1 ? 48 : 24) : s.radius ? 24 : 8;
    const profile: Profile = s.profile ?? [
      [0, 0],
      [w - bevel, 0],
      [w, bevel],
      [w, h - bevel],
      [w - bevel, h],
      [0, h],
    ];
    for (let j = 1; j < profile.length; j++) {
      const [r0, h0] = profile[j - 1]!,
        [r1, h1] = profile[j]!;
      const len = Math.hypot(r1 - r0, h1 - h0);
      if (len < 1e-8) continue;
      const b = positions.length / 3;
      const steps = count / 4;
      for (let i = 0; i < count; i++) {
        const angle = s.round
          ? (i * Math.PI * 2) / count
          : ((Math.floor(i / steps) + (i % steps) / (steps - 1)) * Math.PI) / 2;
        const c = Math.cos(angle),
          v = Math.sin(angle);
        const normal: Point = [(c * (h1 - h0)) / len, (r0 - r1) / len, (v * (h1 - h0)) / len];
        const corner = Math.floor(i / steps);
        for (const [r, z] of [profile[j - 1]!, profile[j]!]) {
          if (s.round) vertex(c * r, z, v * r, normal);
          else {
            const inset = w - r,
              arc = Math.max(0, radius - inset);
            vertex(
              r === 0 ? 0 : (corner === 0 || corner === 3 ? 1 : -1) * (w - inset - arc) + arc * c,
              z,
              r === 0 ? 0 : (corner < 2 ? 1 : -1) * (d - inset - arc) + arc * v,
              normal,
            );
          }
        }
        const a = b + 2 * i,
          next = b + 2 * ((i + 1) % count);
        if (r0 > 0) indices.push(a, a + 1, next);
        if (r1 > 0) indices.push(next, a + 1, next + 1);
      }
    }
  }
  return { positions, normals, indices };
}
export function batches(shapes: Shape[]) {
  const groups = new Map<string, Shape[]>();
  for (const s of shapes) {
    const key = s.name + s.color;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(s);
  }
  return Array.from(groups.values(), (parts) => {
    const { name, color } = parts[0]!;
    const polished = [metal, tin, gold].includes(color);
    return { name, color, polished, geometry: surface(parts) };
  });
}
