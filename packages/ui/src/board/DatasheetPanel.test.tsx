import { expect, test } from "bun:test";
import { act } from "react";
import { CoreClient, CoreProvider } from "@fabdesk/client-core";
// @ts-expect-error The test-only root jsdom dependency has no type declarations.
import { JSDOM } from "jsdom";
import { DatasheetPanel } from "./DatasheetPanel";

test("Files requests datasheets only after expansion, opens the cited page, copies a relative citation and marks missing PDFs", async () => {
  const w = new JSDOM("<div id='mount'></div>", { url: "http://test.invalid" }).window;
  let copied = "";
  const globals = { window: w, document: w.document, HTMLElement: w.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
    navigator: { userAgent: w.navigator.userAgent, clipboard: { writeText: (text: string) => { copied = text; } } } };
  const originals = new Map(Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  try {
    const { createRoot } = await import("react-dom/client");
    const mount: HTMLElement = w.document.getElementById("mount");
    const root = createRoot(mount);
    const link = { ref: "R1", page: 3, path: "docs/resistor.pdf" };
    let requests = 0;
    const client = new CoreClient({ baseUrl: "http://test.invalid", token: "test",
      fetch: async () => {
        requests++;
        return Response.json({ projectId: "test", version: 1, revision: "rev", links: [link, { ...link, path: "lost.pdf" }] });
      } });
    let disconnect = () => {};
    const opened: (typeof link)[] = [];
    try {
      await act(async () => root.render(<CoreProvider client={client} subscribe={(_topics, _event, status) => {
        disconnect = () => status("reconnecting");
        return { close() {} };
      }}>
        <DatasheetPanel projectId="test" selected={link.path} files={[{ path: link.path }]}
          onOpen={(path, target) => { opened.push({ ...target.citation, path }); }} />
      </CoreProvider>));
      expect(mount.querySelector("details")!.open).toBe(false);
      expect(requests).toBe(0);
      await act(async () => mount.querySelector("summary")!.click());
      for (let i = 0; i < 20 && !mount.textContent?.includes("Missing from Files"); i++)
        await act(async () => { await Bun.sleep(5); });
      expect(requests).toBe(1);
      expect(mount.textContent).toContain("Missing from Files");
      expect(mount.textContent).toContain("Link PDF page");
      const buttons = [...mount.querySelectorAll("button")];
      expect(buttons.filter(b => b.textContent === "Open")).toHaveLength(1);
      await act(async () => buttons.find(b => b.textContent === "Open")!.click());
      expect(opened).toEqual([link]);
      await act(async () => buttons.find(b => b.textContent === "Copy citation")!.click());
      await act(async () => disconnect());
      expect(mount.textContent).toContain("Offline");
      expect(buttons.find(b => b.textContent === "Open")!.disabled).toBe(true);
      expect(copied).toBe("R1 · docs/resistor.pdf · p. 3");
    } finally { await act(async () => root.unmount()); }
  } finally {
    for (const [key, value] of originals) {
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    }
    w.close();
  }
});
