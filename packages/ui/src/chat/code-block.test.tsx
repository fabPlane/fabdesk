import { expect, test } from "bun:test";
import { act } from "react";
// @ts-expect-error The test-only root jsdom dependency has no type declarations.
import { JSDOM } from "jsdom";
import { CodeBlock, Markdown } from "./Markdown";
import { CoreClient, CoreProvider } from "@fabdesk/client-core";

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

test("streamed Markdown preserves finished code DOM and updates the active fence, copy and final highlighting", async () => {
  const w = new JSDOM("<body><div id='mount'></div></body>", { url: "http://test.invalid", pretendToBeVisual: true }).window;
  const copies: string[] = [];
  const globals = Object.entries({
    window: w, document: w.document, HTMLElement: w.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
    fabdesk: { copyText: async (value: string) => { copies.push(value); } },
  });
  const originals = new Map(globals.map(([key]) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const { createRoot } = await import("react-dom/client");
  const mount = w.document.querySelector("#mount");
  const root = createRoot(mount);
  const client = new CoreClient({ baseUrl: "http://test.invalid", token: "test", fetch: async () => Response.json([]) });
  const subscribe = () => ({ close() {} });
  const completed = "Here is the result:\n\n```typescript\nconst complete = 123;\n```\n\nAnother example:\n\n";
  const render = (tail: string) => act(async () => root.render(<CoreProvider client={client} subscribe={subscribe}><Markdown text={completed + tail} /></CoreProvider>));
  const highlightReady = async (count: number) => {
    const deadline = Date.now() + 5000;
    while (mount.querySelectorAll(".shiki").length < count && Date.now() < deadline) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    }
    expect(mount.querySelectorAll(".shiki")).toHaveLength(count);
  };
  try {
    await render("```typescript\nconst partial");
    await highlightReady(2);
    const first = mount.querySelector(".shiki");
    const firstButton = mount.querySelector("button");
    const activeButton = mount.querySelectorAll("button")[1];
    expect(first.innerHTML).toContain("--shiki-light");
    expect(first.innerHTML).toContain("--shiki-dark");

    await act(async () => activeButton.click());
    expect(copies).toEqual(["const partial"]);
    expect(activeButton.textContent).toBe("copied");

    // Append while the last fence is open: no rebuild of the completed code or
    // active copy control, and no previous revision masquerading as current.
    await render("```typescript\nconst partial = true;\nconst extra = 2;");
    expect(mount.querySelector(".shiki")).toBe(first);
    expect(mount.querySelector("button")).toBe(firstButton);
    expect(mount.querySelectorAll("button")[1]).toBe(activeButton);
    expect(activeButton.textContent).toBe("copy");
    expect(mount.textContent).toContain("const extra = 2;");

    // An edit with a language switch must still display and copy exact new code.
    await render("```python\nprint('edited')\n```\n\nDone.");
    expect(mount.querySelector(".shiki")).toBe(first);
    expect(mount.textContent).not.toContain("const extra");
    expect(mount.textContent).toContain("Done.");
    expect(mount.textContent).toContain("python");
    await act(async () => activeButton.click());
    expect(copies.at(-1)).toBe("print('edited')");
    await highlightReady(2);
    expect(mount.querySelectorAll(".shiki")[1].textContent).toBe("print('edited')");
    const final = mount.querySelectorAll(".shiki")[1];
    // Both palettes are present, and toggling dark mode does not rebuild DOM.
    w.document.body.classList.add("dark");
    await render("```python\nprint('edited')\n```\n\nDone. More prose.");
    expect(mount.querySelectorAll(".shiki")[1]).toBe(final);
    expect(mount.querySelector(".shiki")).toBe(first);
    expect(final.innerHTML).toContain("--shiki-dark");

    // Twenty or thirty prose chunks after a closed fence must not remount the
    // finished block or rewrite its highlighted DOM (including token spans).
    const span = final.querySelector("span.line");
    const mutations: unknown[] = [];
    const observer = new w.MutationObserver((records: unknown[]) => mutations.push(...records));
    observer.observe(final.parentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    try {
      for (let i = 1; i <= 30; i++) {
        await render("```python\nprint('edited')\n```\n\nDone. " + "More prose. ".repeat(i));
        expect(mount.querySelectorAll(".shiki")[1]).toBe(final);
        expect(final.querySelector("span.line")).toBe(span);
        expect(mount.querySelectorAll("button")[1]).toBe(activeButton);
      }
      expect(mutations).toHaveLength(0);
    } finally {
      observer.disconnect();
    }

    // No-language fences and inline code retain their standard Markdown nodes.
    await render("```\nplain fence\n```\n\nUse `inline`.");
    expect(mount.querySelector(".shiki")).toBe(first);
    expect(mount.textContent).toContain("plain fence");
    expect(mount.textContent).toContain("inline");
    expect(mount.querySelectorAll("button")).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    w.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}, 12000);
