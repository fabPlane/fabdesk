import { expect, test } from "bun:test";
import { act } from "react";
import { CoreClient, CoreProvider } from "@fabdesk/client-core";
import { QueryClient } from "@tanstack/react-query";
// @ts-expect-error Root test dependency has no declarations.
import { JSDOM } from "jsdom";
import { useUiStore } from "../stores/ui";
import { DrcTab } from "./DrcTab";

test("Checks opens manual readings on demand and never submits a draft for a changed board", async () => {
  const w = new JSDOM("<div id='root'></div>", { url: "http://test.invalid" }).window;
  const globals = {
    window: w,
    document: w.document,
    HTMLElement: w.HTMLElement,
    FormData: w.FormData,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const originals = new Map(
    Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  Object.assign(globalThis, globals);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  const previous = useUiStore.getState();
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const projectId = "fixture";
  let revision = "a".repeat(64),
    loads = 0;
  const posts: unknown[] = [];
  const client = new CoreClient({
    baseUrl: "http://test.invalid",
    token: "test",
    fetch: async (url, init) => {
      if (url.endsWith("/bench")) {
        loads++;
        if (init?.method === "POST") posts.push(JSON.parse(String(init.body)));
        return Response.json({ projectId, revision, version: null, entries: [] });
      }
      return Response.json(null, { status: 404 });
    },
  });
  const click = async (label: string) => {
    const button = Array.from(document.querySelectorAll("button,summary")).find((el) =>
      el.textContent?.includes(label),
    ) as HTMLElement;
    if (!button) throw new Error("Missing " + label + " in " + document.body.textContent);
    await act(async () => button.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  };
  try {
    useUiStore.setState({ activeProjectId: projectId });
    cache.setQueryData(["board-sources", projectId], { mode: "single", sources: [] });
    cache.setQueryData(["project", projectId], { files: [{ path: "board.kicad_pcb" }] });
    await act(async () =>
      root.render(
        <CoreProvider client={client} queryClient={cache} subscribe={() => ({ close() {} })}>
          <DrcTab />
        </CoreProvider>,
      ),
    );
    expect(loads).toBe(0);
    await click("Manual bench checklist");
    await click("Add reading");
    const fill = (name: string, value: string) => {
      document.querySelector<HTMLInputElement>('input[name="' + name + '"]')!.value = value;
    };
    fill("label", "Rail");
    fill("unit", "V");
    fill("min", "1");
    fill("max", "0");
    await click("Save reading");
    expect(posts).toHaveLength(0);
    fill("min", "-1");
    fill("actual", "0");
    fill("source", "DMM");
    await click("Save reading");
    expect(posts).toEqual([
      {
        projectId,
        revision,
        version: null,
        action: "add",
        reading: { label: "Rail", unit: "V", min: -1, max: 0, actual: 0, source: "DMM" },
      },
    ]);
    await click("Add reading");
    revision = "b".repeat(64);
    await click("Refresh");
    expect(document.body.textContent).toContain("Board or checklist changed");
    expect(document.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
    cache.clear();
    useUiStore.setState(previous, true);
    w.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
