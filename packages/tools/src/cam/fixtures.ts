/**
 * Prismatic solids used by tests and as a documented example for feature recognition.
 * Plate with four through holes, a centre slot, and a rectangular pocket.
 */
import type { CamSolid } from "./types";

/** 80 × 60 × 8 mm plate; four Ø4.2 holes; 20 × 6 × 4 mm centre slot; 24 × 16 × 3 mm pocket. */
export function fixturePlate(): CamSolid {
  const xmin = 0;
  const xmax = 80;
  const ymin = 0;
  const ymax = 60;
  const zmin = 0;
  const zmax = 8;
  const holes = [
    { id: "H1", x: 10, y: 10 },
    { id: "H2", x: 70, y: 10 },
    { id: "H3", x: 10, y: 50 },
    { id: "H4", x: 70, y: 50 },
  ].map((h) => ({
    id: h.id,
    x: h.x,
    y: h.y,
    zTop: zmax,
    diameterMm: 4.2,
    depthMm: 8,
    through: true,
  }));
  return {
    id: "fixture-plate",
    name: "Fixture plate",
    source: "fixture:plate",
    envelope: { xmin, xmax, ymin, ymax, zmin, zmax },
    topZ: zmax,
    holes,
    pockets: [
      {
        id: "P1",
        xmin: 18,
        xmax: 42,
        ymin: 12,
        ymax: 28,
        zTop: zmax,
        depthMm: 3,
      },
    ],
    slots: [
      {
        id: "S1",
        x0: 30,
        y0: 38,
        x1: 50,
        y1: 38,
        widthMm: 6,
        zTop: zmax,
        depthMm: 4,
      },
    ],
    outerProfile: {
      closed: true,
      points: [
        [xmin, ymin],
        [xmax, ymin],
        [xmax, ymax],
        [xmin, ymax],
      ],
    },
  };
}

export const FIXTURE_IDS = ["fixture-plate"] as const;

export function fixtureById(id: string): CamSolid | null {
  if (id === "fixture-plate" || id === "plate") return fixturePlate();
  return null;
}
