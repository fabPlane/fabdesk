import { z } from "zod/v4";

export const BenchReading = z
  .strictObject({
    label: z.string().trim().min(1).max(120),
    min: z.number(),
    max: z.number(),
    unit: z.string().trim().min(1).max(24),
    actual: z.number().optional(),
    source: z.string().trim().max(500).optional(),
  })
  .refine((row) => row.min <= row.max, "Minimum must not exceed maximum");
export type BenchReading = z.infer<typeof BenchReading>;

export const BenchEntry = z.strictObject({
  id: z.uuid(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  reading: BenchReading,
});

const guard = {
  projectId: z.string().min(1),
  revision: BenchEntry.shape.revision,
  version: z.uuid().nullable(),
};
export const BenchChange = z.discriminatedUnion("action", [
  z.strictObject({ ...guard, action: z.literal("add"), reading: BenchReading }),
  z.strictObject({ ...guard, action: z.literal("edit"), id: z.uuid(), reading: BenchReading }),
  z.strictObject({ ...guard, action: z.literal("delete"), id: z.uuid() }),
]);
export type BenchChange = z.infer<typeof BenchChange>;
export type BenchReport = {
  projectId: string;
  revision: string | null;
  version: string | null;
  entries: (z.infer<typeof BenchEntry> & { status: "unknown" | "pass" | "fail" | "stale" })[];
};
