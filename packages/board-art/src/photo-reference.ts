type Point = [number, number];
type Size = { width: number; height: number };

function fields(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Expected JSON object");
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw Error("Unknown spec or landmark field");
  return value as Record<string, unknown>;
}

function point(value: unknown): Point {
  if (!Array.isArray(value) || value.length !== 2 || !value.every(Number.isFinite))
    throw Error("Expected finite [x,y] coordinates");
  return [value[0], value[1]];
}

function board(value: unknown): Point {
  const p = point(value);
  if (p.some((v) => Math.abs(v) > 1e6)) throw Error("Board coordinate exceeds 1 million mm");
  return p;
}

function distance([x, y]: Point, [u, v]: Point) {
  return Math.hypot(x - u, y - v);
}

function center(points: Point[]): Point {
  let x = 0,
    y = 0;
  for (const [u, v] of points) {
    x += u;
    y += v;
  }
  return [x / points.length, y / points.length];
}

// Measure coverage perpendicular to the longest baseline, independent of input order.
function spread(points: Point[], minimum: number) {
  let start = points[0]!,
    end = points[1]!,
    length = 0;
  for (const [i, p] of points.entries()) {
    for (const q of points.slice(i + 1)) {
      const d = distance(p, q);
      if (d < minimum) throw Error("Repeated or too close landmarks (minimum 2 px and 0.01 mm)");
      if (d > length) {
        start = p;
        end = q;
        length = d;
      }
    }
  }
  const [x, y] = start;
  const offset = Math.max(
    ...points.map(([u, v]) => Math.abs((end[0] - x) * (v - y) - (end[1] - y) * (u - x)) / length),
  );
  return { baseline: length, maxPerpendicularOffset: offset };
}

/** Fit measured correspondences only. Pixel centers and board axes both use y down. */
export function photoReference({ width, height }: Size, input: unknown) {
  if (![width, height].every((n) => Number.isInteger(n) && n > 0 && n <= 16384) || width * height > 64e6)
    throw Error("Invalid or excessive PNG dimensions");
  function pixel(value: unknown): Point {
    const [x, y] = point(value);
    if (x < 0 || y < 0 || x > width - 1 || y > height - 1) throw Error("Point outside image");
    return [x, y];
  }

  const {
    side,
    mirrorX,
    toleranceMm,
    landmarks,
    imageQueries = [],
    boardQueries = [],
  } = fields(input, ["side", "mirrorX", "toleranceMm", "landmarks", "imageQueries", "boardQueries"]);
  if (side !== "front" && side !== "back") throw Error("Specify side front or back");
  if (typeof mirrorX !== "boolean") throw Error("Specify mirrorX true or false");
  if (typeof toleranceMm !== "number" || !Number.isFinite(toleranceMm) || toleranceMm <= 0)
    throw Error("Specify a positive finite toleranceMm");
  if (!Array.isArray(landmarks) || landmarks.length < 2 || landmarks.length > 128)
    throw Error("Expected 2 to 128 measured landmarks");
  if (!Array.isArray(imageQueries) || !Array.isArray(boardQueries) || imageQueries.length + boardQueries.length > 1024)
    throw Error("Expected query arrays with at most 1024 points total");

  const pairs = landmarks.map((item) => {
    const { imagePx, boardMm } = fields(item, ["imagePx", "boardMm"]);
    return { imagePx: pixel(imagePx), boardMm: board(boardMm) };
  });
  const pixels = pairs.map((p) => p.imagePx);
  const measured = pairs.map((p) => p.boardMm);
  const imageSpreadPx = spread(pixels, 2);
  const boardSpreadMm = spread(measured, 0.01);
  const [cx, cy] = center(pixels);
  const [cu, cv] = center(measured);
  const sign = mirrorX ? -1 : 1;

  // Centering removes translation. Fit complex multiplier a + ib after reflection.
  let dot = 0,
    cross = 0,
    energy = 0;
  for (const { imagePx, boardMm } of pairs) {
    const x = sign * (imagePx[0] - cx),
      y = imagePx[1] - cy;
    const u = boardMm[0] - cu,
      v = boardMm[1] - cv;
    dot += x * u + y * v;
    cross += x * v - y * u;
    energy += x * x + y * y;
  }
  const a = dot / energy,
    b = cross / energy;
  const mmPerPixel = Math.hypot(a, b);
  if (mmPerPixel * imageSpreadPx.baseline < 0.005) throw Error("Degenerate fitted scale");
  function forward([x, y]: Point): Point {
    const dx = sign * (x - cx),
      dy = y - cy;
    return [cu + a * dx - b * dy, cv + b * dx + a * dy];
  }
  function inverse([u, v]: Point): Point {
    const du = (u - cu) / mmPerPixel ** 2,
      dv = (v - cv) / mmPerPixel ** 2;
    // Snap only inverse roundoff at the outermost pixel centers.
    const edge = (n: number, last: number) => (Math.abs(n) < 1e-8 ? 0 : Math.abs(n - last) < 1e-8 ? last : n);
    return pixel([edge(cx + sign * (a * du + b * dv), width - 1), edge(cy - b * du + a * dv, height - 1)]);
  }

  const residualsMm = pairs.map((p) => distance(forward(p.imagePx), p.boardMm));
  const maxMm = Math.max(...residualsMm);
  if (maxMm > toleranceMm) throw Error(`Maximum residual ${maxMm} mm exceeds toleranceMm`);
  const warnings = [
    "Reference only. Fit residuals do not establish precision, distortion bounds or manufacturing readiness.",
  ];
  if (pairs.length === 2) warnings.push("Two points give no independent check of distortion, precision or mirroring.");
  if (
    imageSpreadPx.maxPerpendicularOffset < Math.max(2, imageSpreadPx.baseline * 0.01) ||
    boardSpreadMm.maxPerpendicularOffset < Math.max(0.01, boardSpreadMm.baseline * 0.01)
  )
    warnings.push("Little or no off-axis coverage. Mirror orientation may be ambiguous.");

  return {
    side,
    mirrorX,
    warnings,
    transform: { mmPerPixel, rotationDeg: (Math.atan2(b, a) * 180) / Math.PI, translationMm: forward([0, 0]) },
    fit: {
      toleranceMm,
      residualsMm,
      maxMm,
      rmsMm: Math.hypot(...residualsMm) / Math.sqrt(pairs.length),
      imageSpreadPx,
      boardSpreadMm,
    },
    imageToBoard: imageQueries.map(pixel).map((imagePx) => ({ imagePx, boardMm: board(forward(imagePx)) })),
    boardToImage: boardQueries.map(board).map((boardMm) => ({ boardMm, imagePx: inverse(boardMm) })),
  };
}
