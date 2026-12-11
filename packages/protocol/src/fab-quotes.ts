import { z } from "zod/v4";

// These are the bare-board CAM archives produced by export_zip and board_release.
export const FabQuoteArchive = z.string().max(320).regex(
  /^exports\/(?:[A-Za-z0-9][A-Za-z0-9_-]*\/)*(?:fabrication|[A-Za-z0-9][A-Za-z0-9._-]*-(?:fabrication|gerbers))\.zip$/,
  "Choose a fabrication or Gerber ZIP in this project's exports folder.",
);

const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const FabQuoteRevision = z.object({
  boardSha256: digest,
  archivePath: FabQuoteArchive,
  archiveSha256: digest,
}).strict();
export type FabQuoteRevision = z.infer<typeof FabQuoteRevision>;

export const RecordFabQuote = z.object({
  revision: FabQuoteRevision,
  quantity: z.number().int().min(1).max(1_000_000),
  amount: z.string().trim().regex(/^\d{1,9}(?:\.\d{1,4})?$/, "Enter a price as a decimal amount."),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Enter a three-letter currency code."),
  leadTime: z.string().trim().min(1).max(80),
  options: z.string().trim().min(1).max(240),
}).strict();
export type RecordFabQuote = z.infer<typeof RecordFabQuote>;

export type FabQuote = RecordFabQuote & { id: string; recordedAt: string };
export type FabQuoteHistory = {
  archivePaths: string[];
  currentRevision: FabQuoteRevision | null;
  quotes: FabQuote[];
  unavailableReason?: string;
};

export function sameFabQuoteRevision(a: FabQuoteRevision, b: FabQuoteRevision): boolean {
  return a.boardSha256 === b.boardSha256 &&
    a.archivePath === b.archivePath && a.archiveSha256 === b.archiveSha256;
}
