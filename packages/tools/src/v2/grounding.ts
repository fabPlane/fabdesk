import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdtemp, rm, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { release } from "@fabdesk/board-workflow";
import { z } from "zod/v4";
import { jailPath } from "../fs";
import { ToolError } from "../registry";

export const datasheet = z.strictObject({
  path: z.string().regex(/\.pdf$/i),
  page: z.number().int().min(1).max(10000),
  quotes: z
    .array(
      z.strictObject({
        rating: z.string().min(1).max(120),
        quote: z.string().trim().min(3).max(400),
      }),
    )
    .max(16)
    .default([]),
});
export async function groundPart(
  dir: string | undefined,
  code: string | undefined,
  pdf: z.output<typeof datasheet> | undefined,
  signal: AbortSignal,
) {
  const scratch = await mkdtemp(join(tmpdir(), "fabdesk-part-"));
  try {
    let electrical, availability;
    if (pdf) {
      if (!dir) throw new ToolError("Open a project containing the PDF.", "invalid_args");
      const path = await jailPath(dir, pdf.path);
      const info = await stat(path).catch(() => {
        throw new ToolError("Cannot open the project PDF.", "invalid_args");
      });
      if (!info.isFile() || info.size > 32 * 1024 * 1024)
        throw new ToolError("Expected a PDF up to 32 MiB.", "invalid_args");
      const bytes = await readFile(path);
      if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-")))
        throw new ToolError("Invalid PDF header.", "invalid_args");
      const local = join(scratch, "source.pdf");
      await writeFile(local, bytes);
      const page = String(pdf.page);
      const { stdout } = await promisify(execFile)(
        "pdftotext",
        ["-layout", "-f", page, "-l", page, local, "-"],
        { timeout: 10000, maxBuffer: 512 * 1024, signal },
      ).catch((err: NodeJS.ErrnoException) => {
        signal.throwIfAborted();
        if (err.code === "ENOENT")
          throw new ToolError("Install pdftotext (Poppler) to read datasheets.", "unavailable");
        throw new ToolError(
          "Cannot extract PDF page " +
            page +
            ". Check the page number, encryption and PDF integrity.",
          "invalid_args",
        );
      });
      if (!stdout.trim())
        throw new ToolError(
          "No extractable text on page " +
            page +
            ". Check the page number or supply a text PDF with OCR.",
          "precondition",
        );
      const flat = stdout.replace(/\s+/g, " ");
      electrical = {
        path: pdf.path,
        page: pdf.page,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        excerpt: stdout.slice(0, 6000),
        citations: pdf.quotes.map((q) => ({
          ...q,
          quotePresent: flat.includes(q.quote.replace(/\s+/g, " ")),
        })),
        scope:
          "Caller-supplied rating labels. Quote matches only, no inference of operating limits.",
      };
    }
    if (code) {
      const url = release.LCSC_URL(code);
      const rec = await new release.Fetch(scratch, { signal, shared: null }).get(
        "lcsc-" + code,
        url,
      );
      const data = (rec?.body as release.JsonObj | undefined)?.["result"];
      availability = {
        code,
        url,
        status: !rec ? "offline" : data?.productModel ? "found" : "unavailable",
        fetched: rec?.fetched ?? null,
        mpn: data?.productModel ?? null,
        stock: data?.stockNumber ?? null,
        manufacturer: data?.brandNameEn ?? null,
        datasheet: data?.pdfUrl ?? null,
      };
    }
    return { electrical, availability };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
