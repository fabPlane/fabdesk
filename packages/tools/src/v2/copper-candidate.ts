import { z } from "zod/v4";
import { PcbGeometry } from "../tools/native-edit";
import { ToolError } from "../registry";

// File format only. Expand through the same validated, transactional track editor as inline calls.
const point = z.union([z.tuple([z.number(), z.number()]), z.string().regex(/^.+\.[^.]+$/)]);
const path = z.strictObject({
  net: z.string().min(1),
  width: z.number().positive(),
  layer: z.string().regex(/^(?:F|B|In(?:[1-9]|[12]\d|30))\.Cu$/),
  points: z.array(point).min(2).max(5001),
});
const candidate = PcbGeometry.pick({ tracks: true, vias: true })
  .extend({
    paths: z.array(path).max(5000).optional(),
    expectedPcbRevision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();

function endpoint(value: z.infer<typeof point>) {
  if (Array.isArray(value)) return { x: value[0], y: value[1] };
  const dot = value.lastIndexOf(".");
  return { reference: value.slice(0, dot), pad: value.slice(dot + 1) };
}

export function parseCopperCandidate(input: unknown) {
  const parsed = candidate.safeParse(input);
  if (!parsed.success)
    throw new ToolError(
      "Invalid copper candidate: " +
        parsed.error.issues
          .slice(0, 5)
          .map((i) => i.path.join(".") + ": " + i.message)
          .join("; "),
      "invalid_args",
    );
  const { paths, tracks, vias, expectedPcbRevision } = parsed.data;
  if (!paths?.length) return { tracks, vias, expectedPcbRevision };
  const all = [...(tracks ?? [])];
  for (const { points, ...common } of paths) {
    if (all.length + points.length - 1 > 5000)
      throw new ToolError("Combined tracks and path segments exceed 5000.", "invalid_args");
    let start = endpoint(points[0]!);
    for (const value of points.slice(1)) {
      const end = endpoint(value);
      all.push({ ...common, start, end });
      start = end;
    }
  }
  return { tracks: all, vias, expectedPcbRevision };
}
