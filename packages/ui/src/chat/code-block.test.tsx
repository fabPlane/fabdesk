import { expect, test } from "bun:test";
import { act } from "react";
// @ts-expect-error The test-only root jsdom dependency has no type declarations.
import { JSDOM } from "jsdom";
import { CodeBlock } from "./Markdown";

test("a streaming code update never displays highlighting from an older snippet", async () => {
  const w = new JSDOM("<body><div id='mount'></div></body>", { url: "http://test.invalid", pretendToBeVisual: true }).window;
  const globals = Object.entries({ window: w, document: w.document, HTMLElement: w.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
  const originals = new Map(globals.map(([key]) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client");
  const mount = w.document.querySelector("#mount");
  const root = createRoot(mount);
  try {
    await act(async () => root.render(<CodeBlock code="const oldSnippet = 1;" lang="javascript" />));
    // Wait for the actual Shiki result, not merely the raw fallback.
    const deadline = Date.now() + 5000;
    while (!mount.querySelector(".shiki") && Date.now() < deadline) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    }
    expect(mount.querySelector(".shiki")).not.toBeNull();
    await act(async () => root.render(<CodeBlock code="const newSnippet = 2;" lang="javascript" />));
    expect(mount.textContent).toContain("newSnippet");
    expect(mount.textContent).not.toContain("oldSnippet");
  } finally {
    await act(async () => root.unmount());
    w.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}, 8000);
