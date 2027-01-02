import { expect, test } from "bun:test";
import { HighlightCache } from "./highlight-cache";

test("byte limit evicts least recently used entries including key bytes", () => {
  const cache = new HighlightCache(20);
  cache.set("a", "1234"); // 10 bytes
  cache.set("b", "1234"); // 10 bytes
  expect(cache.get("a")).toBe("1234");
  cache.set("c", "1234");
  expect(cache.get("b")).toBeUndefined();
  expect(cache.get("a")).toBe("1234");
  expect(cache.get("c")).toBe("1234");
});

test("entry count is bounded independently of byte size", () => {
  const cache = new HighlightCache(100, 2);
  cache.set("a", "");
  cache.set("b", "");
  cache.set("c", "");
  expect(cache.get("a")).toBeUndefined();
  expect(cache.get("b")).toBe("");
});

test("oversized entries are not retained and replacement updates the accounting", () => {
  const cache = new HighlightCache(20);
  cache.set("a", "12345678");
  cache.set("a", "1");
  cache.set("b", "1234");
  cache.set("c", "12345678901234567890");
  expect(cache.get("c")).toBeUndefined();
  expect(cache.get("a")).toBe("1");
  expect(cache.get("b")).toBe("1234");
  cache.set("a", "12345678901234567890");
  expect(cache.get("a")).toBeUndefined();
});
