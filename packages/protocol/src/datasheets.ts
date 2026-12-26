import { z } from "zod/v4";

export const DatasheetLink = z.strictObject({
  ref: z.string().max(48).regex(/^[A-Za-z]+[0-9]+[A-Za-z]?$/),
  page: z.int().positive(),
  path: z.string().max(1024).regex(/\.pdf$/i).refine(path =>
    !/[\\:\x00-\x1f]/.test(path) && path.split("/").every(part =>
      part && !part.startsWith(".") && !/[ .]$/.test(part) && part !== "node_modules")),
});
export type DatasheetLink = z.infer<typeof DatasheetLink>;

export const Datasheets = z.strictObject({
  version: z.literal(1),
  projectId: z.string().min(1),
  links: z.array(DatasheetLink).max(500),
});
export type DatasheetList = z.infer<typeof Datasheets> & { revision: string };
