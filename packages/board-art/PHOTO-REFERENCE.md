# Measured photo reference

Use a photo and physical measurements to look up coordinates on a flat board.
The command reads two local files and writes one JSON report to stdout.
Supply both flags exactly once, without other inspect options. No project,
daemon, credentials or network access is needed. On failure, inspect exits
with status 2 and writes a JSON error to stderr, leaving stdout empty.

```sh
fabpcb inspect --photo photo.png --calibration measurements.json
```

From the repository root, the equivalent source command is
`bun apps/core/src/main.ts inspect --photo photo.png --calibration measurements.json`.
Both use the same file reader as the standalone Bun command below. The
standalone command reports errors on stdout with exit status 1.

```sh
bun packages/board-art/src/photo-reference-cli.ts photo.png measurements.json
```

Example `measurements.json` for a 64 × 48 photo (replace the example values
with measurements for your exact photo and board):

```json
{
  "side": "front",
  "mirrorX": false,
  "toleranceMm": 0.1,
  "landmarks": [
    { "imagePx": [4, 4], "boardMm": [18, 32] },
    { "imagePx": [44, 4], "boardMm": [18, 52] },
    { "imagePx": [4, 24], "boardMm": [8, 32] }
  ],
  "imageQueries": [[10, 12]],
  "boardQueries": [[14, 35]]
}
```

The example maps pixel [10, 12] to [14, 35] mm and back, with 0.5 mm per
pixel, 90° clockwise rotation and a translation of [20, 30] mm. Both query
arrays are optional. Results appear in input order under `imageToBoard` and
`boardToImage`.

## Choosing landmarks and orientation

- Pick widely spaced, identifiable locations on one plane. Measure their
  positions in millimetres relative to one fixed physical origin. Use x right
  and y down in your chosen board view. Supply the corresponding raw PNG
  pixel centers, from [0, 0] at top left through [width − 1, height − 1].
  Fractional coordinates are allowed. Ignore viewer rotation and metadata.
- Set `side` to `front` or `back` to record which face was photographed.
  Independently set `mirrorX` to true if the photo needs a left-right
  reflection to match the handedness of your board view, otherwise false.
  For example, a back photo measured in a front-facing frame usually needs
  reflection unless already mirrored. Neither choice is inferred.
- The transform negates x if requested, rotates clockwise about the origin
  by `rotationDeg`, scales uniformly by `mmPerPixel`, then adds
  `translationMm`. All pairs receive equal weight in the least-squares fit.
  Choose a positive finite `toleranceMm` for the largest acceptable Euclidean
  landmark residual. A larger residual rejects the entire result. Check
  measurements, handedness and perspective if this happens.

## Reading the limits of a fit

**Two points give no independent check of distortion, precision or mirroring.**
Either mirror choice can fit two points exactly. Add at least one landmark
well away from the longest baseline. The report gives that baseline and
maximum perpendicular offset in each frame. Offsets below 1% of the baseline
or the minimum spacing trigger a warning.

`fit.residualsMm` follows landmark order. `rmsMm` and `maxMm` summarize
errors **at the same points used to fit**. Even zero residuals cannot
establish accuracy elsewhere. Perspective, lens distortion, measurement
errors and extrapolation beyond landmarks can all affect results. Check
separate physical measurements before relying on a location. There is no
precision estimate, design inference, manufacturing output or readiness check.

## Input limits and provenance

- Regular files only. PNG up to 32 MiB, 16,384 pixels per axis, 64 million
  pixels total and 4,096 chunks. Use static non-interlaced 8-bit RGB or RGBA.
  The CLI checks signature, header, chunk framing, CRCs and critical chunk
  order. It never inflates data or decodes pixels. Corrupt compressed data
  with valid framing may pass. Ancillary metadata is uninterpreted.
  `source.sha256` hashes every byte of the supplied PNG, including metadata.
- UTF-8 JSON up to 64 KiB. Use the fields shown above. Supply 2–128 pairs,
  each separated from every other by at least 2 px and 0.01 mm. A fitted
  longest image baseline below 0.005 mm is rejected as collapsed. These
  limits guard against degeneracy and do not certify accuracy.
- Up to 1,024 queries combined. Coordinates must be finite numbers.
  Board coordinates are limited to ±1,000,000 mm per axis. Image points,
  including inverse results, must lie within the pixel centers above
  (inverse roundoff within 1e-8 px of an edge is snapped to it).
