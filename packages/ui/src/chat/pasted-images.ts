/** The part of a paste event's `clipboardData` this reads; structural so tests need no DOM. */
export interface ClipboardContent {
  files: ArrayLike<File>;
  getData(format: string): string;
}

/**
 * The images a paste should attach. A clipboard that also carries plain text (a spreadsheet or
 * document selection, which comes with a rendered picture of itself) pastes as text instead.
 */
export function pastedImages(clipboard: ClipboardContent | null): File[] {
  if (!clipboard || clipboard.getData("text/plain")) return [];
  return Array.from(clipboard.files).filter(file => file.type.startsWith("image/"));
}

/** `pasted-<time>[-n].png|jpg`: clipboard images are all named `image.png`, which says nothing in a file list. */
export function pastedImageName(mime: string, now: number, index: number): string {
  return `pasted-${now}${index ? `-${index + 1}` : ""}.${mime === "image/jpeg" ? "jpg" : "png"}`;
}

/** Projects store PNG and JPEG; anything else the browser can decode (WebP, GIF, BMP…) is redrawn as PNG. */
export async function asPngOrJpeg(image: Blob): Promise<Blob> {
  if (image.type === "image/png" || image.type === "image/jpeg") return image;
  const bitmap = await createImageBitmap(image);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This image could not be converted. Paste a PNG or JPEG instead.");
    context.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(
      blob => blob ? resolve(blob) : reject(new Error("This image could not be converted. Paste a PNG or JPEG instead.")), "image/png"));
  } finally {
    bitmap.close();
  }
}
