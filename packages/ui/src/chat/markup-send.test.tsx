import { expect, test } from "bun:test";
import { act } from "react";
import { QueryClient } from "@tanstack/react-query";
import { CoreClient, CoreProvider } from "@fabdesk/client-core";
import { ProjectManifest, Settings } from "@fabdesk/protocol";
// @ts-expect-error The test-only root jsdom dependency has no type declarations.
import { JSDOM } from "jsdom";
import { useUiStore } from "../stores/ui";
import { registerMarkupCapture } from "../markup/session";
import { ThreadView } from "./ThreadView";

test("a failed send keeps markup open with its strokes; the accepted retry attaches the marked view and closes it", async () => {
  const w = new JSDOM("<body><div id='mount'></div></body>", { url: "http://test.invalid", pretendToBeVisual: true }).window;
  const globals = Object.entries({
    window: w, document: w.document, HTMLElement: w.HTMLElement, HTMLInputElement: w.HTMLInputElement,
    requestAnimationFrame: w.requestAnimationFrame.bind(w), cancelAnimationFrame: w.cancelAnimationFrame.bind(w),
    ResizeObserver: class { observe() {} disconnect() {} },
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const originals = new Map(globals.map(([key]) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const originalUi = useUiStore.getState();
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(w.document.querySelector("#mount"));
  const manifest = ProjectManifest.parse({ schema: 1, id: "blinky", name: "Blinky", createdAt: "", updatedAt: "", board: {} });
  const project = { id: "blinky", name: "Blinky", path: "/projects/blinky", createdAt: "", updatedAt: "", isDraft: false, manifest, files: [] };
  const thread = { id: "t", projectId: "blinky", agentId: "claude", model: null, title: "Chat", runtimeMode: "full" };
  const sends: Record<string, unknown>[] = [];
  let uploads = 0;
  let failuresLeft = 1;
  const client = new CoreClient({ baseUrl: "http://test.invalid", token: "test", fetch: async (url, init) => {
    const parsed = new URL(String(url));
    const path = parsed.pathname + parsed.search;
    if (path === "/projects/blinky/sketches" && init?.method === "POST") {
      uploads++;
      return Response.json({ path: `sketches/markup-${uploads}.png` });
    }
    if (path === "/threads/t/messages?queue=1" && init?.method === "POST") {
      sends.push(JSON.parse(String(init.body)));
      if (failuresLeft > 0) {
        failuresLeft--;
        return Response.json({ code: "precondition", error: "Try again later" }, { status: 412 });
      }
      return Response.json({ messageId: "m" }, { status: 202 });
    }
    if (path === "/projects/blinky") return Response.json(project);
    if (path === "/projects/blinky/finish-it") return Response.json({ session: null });
    if (path === "/threads/t") return Response.json(thread);
    if (path === "/doctor") return Response.json({ agents: [{ id: "claude", installed: true, displayName: "Claude", models: [] }] });
    return Response.json([]);
  } });
  qc.setQueryData(["settings"], Settings.parse({ defaultAgent: "claude", agents: {} }));
  qc.setQueryData(["project", "blinky"], project);
  qc.setQueryData(["thread", "t"], thread);
  let captures = 0;
  registerMarkupCapture(async () => {
    captures++;
    return { blob: new Blob(["png"], { type: "image/png" }), context: "[markup]\nview: pcb\nrefdes: U1" };
  });
  useUiStore.setState({
    activeProjectId: "blinky", activeThreadId: "t", workspaceArea: "boards", boardTab: "pcb", markupOpen: true,
    drafts: { t: "Why is this trace so thin?" }, attachments: { t: [] },
  });
  try {
    await act(async () => root.render(<CoreProvider client={client} queryClient={qc} subscribe={() => ({ close() {} })}>
      <ThreadView presentation="chat" />
    </CoreProvider>));
    const send = () => (w.document.querySelector('[aria-label="Send message"]') as HTMLButtonElement).click();

    await act(async () => { send(); await Bun.sleep(25); });
    expect(sends).toHaveLength(1);
    // The send was refused: markup (and its strokes) must survive for a retry.
    expect(useUiStore.getState().markupOpen).toBe(true);
    expect(useUiStore.getState().drafts["t"]).toBe("Why is this trace so thin?");

    await act(async () => { send(); await Bun.sleep(25); });
    expect(sends).toHaveLength(2);
    expect(captures).toBe(2);
    expect(sends[1]).toMatchObject({
      content: "Why is this trace so thin?\n\n[markup]\nview: pcb\nrefdes: U1",
      attachments: [{ path: "sketches/markup-2.png", mime: "image/png", role: "markup" }],
    });
    expect(useUiStore.getState().markupOpen).toBe(false);
  } finally {
    registerMarkupCapture(null);
    await act(async () => { root.unmount(); await Bun.sleep(0); });
    qc.clear();
    useUiStore.setState(originalUi);
    for (const [key, property] of originals) {
      if (property) Object.defineProperty(globalThis, key, property);
      else Reflect.deleteProperty(globalThis, key);
    }
    w.close();
  }
});
