import { expect, test } from "bun:test";
import { pastedImageName, pastedImages } from "./pasted-images";

const clipboard = (files: File[], text = "") => ({ files, getData: (format: string) => format === "text/plain" ? text : "" });
const png = new File([new Uint8Array([1])], "image.png", { type: "image/png" });

test("a pasted screenshot is attached; other files and plain text are left to the normal paste", () => {
  const pdf = new File(["%PDF"], "notes.pdf", { type: "application/pdf" });
  expect(pastedImages(clipboard([png, pdf]))).toEqual([png]);
  expect(pastedImages(clipboard([]))).toEqual([]);
  expect(pastedImages(null)).toEqual([]);
});

test("a text selection that carries a picture of itself pastes as text", () => {
  expect(pastedImages(clipboard([png], "R1\t10k"))).toEqual([]);
});

test("pasted images get distinct names with an extension the project accepts", () => {
  expect(pastedImageName("image/png", 1700, 0)).toBe("pasted-1700.png");
  expect(pastedImageName("image/jpeg", 1700, 1)).toBe("pasted-1700-2.jpg");
});
