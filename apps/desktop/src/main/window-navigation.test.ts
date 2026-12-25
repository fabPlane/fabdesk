import { expect, test } from "bun:test";
import { externalWebLink, sameRendererPage } from "./window-navigation";

test("only the current renderer document can reload", () => {
  for (const page of ["file:///app/index.html", "http://localhost:5173/"]) {
    expect(sameRendererPage(page + "?a", page + "#b")).toBe(true);
    for (const target of [page + "other", "file:///other.html", "file://server/share", "https://example.org/"])
      expect(sameRendererPage(page, target)).toBe(false);
  }
  expect(sameRendererPage("", "file:///app/index.html")).toBe(false);
});

test("new windows can only open web links externally", () => {
  for (const url of ["https://example.org", "http://localhost"]) expect(externalWebLink(url)).toBe(true);
  for (const url of ["file:///app/index.html", "file://server/share", "data:text/html,test", "custom://app"])
    expect(externalWebLink(url)).toBe(false);
});
