import { expect, test } from "bun:test";
import { act } from "react";
import { QueryClient } from "@tanstack/react-query";
import { CoreClient, CoreProvider } from "@fabdesk/client-core";
import { Settings } from "@fabdesk/protocol";
// @ts-expect-error The test-only root jsdom dependency has no type declarations.
import { JSDOM } from "jsdom";
import { LanguageProvider } from "../i18n/LanguageProvider";
import { useUiStore } from "../stores/ui";
import { SettingsDialog } from "./SettingsDialog";

test("Appearance saves language locally, resets a draft and restores automatic detection", async () => {
  const w = new JSDOM("<body><div id='mount'></div></body>", { url: "http://test.invalid", pretendToBeVisual: true }).window;
  w.matchMedia = () => ({ matches: false });
  const globals = Object.entries({
    window: w, document: w.document, HTMLElement: w.HTMLElement,
    requestAnimationFrame: w.requestAnimationFrame.bind(w), cancelAnimationFrame: w.cancelAnimationFrame.bind(w),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const originals = new Map(globals.map(([key]) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const originalUi = useUiStore.getState();
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(w.document.getElementById("mount"));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const settings = Settings.parse({});
  const writes: string[] = [];
  const client = new CoreClient({ baseUrl: "http://test.invalid", token: "test", fetch: async (url, init) => {
    if (init?.method && init.method !== "GET") writes.push(String(url));
    return Response.json(String(url).endsWith("/settings") ? settings : {});
  } });
  try {
    useUiStore.setState({ language: "auto", settingsOpen: true, settingsSection: "appearance" });
    await act(async () => root.render(
      <CoreProvider client={client} queryClient={qc} subscribe={() => ({ close() {} })}>
        <LanguageProvider preferred={["ja-JP"]}><SettingsDialog /></LanguageProvider>
      </CoreProvider>
    ));
    const select = document.querySelector<HTMLSelectElement>('.fd-settings select')!;
    expect(select.options).toHaveLength(13);
    expect(select.options[0]?.text).toBe("自動 (日本語)");
    const choose = (code: string) => act(async () => {
      select.value = code;
      select.dispatchEvent(new w.Event("change", { bubbles: true }));
    });
    const click = (label: string) => act(async () => {
      Array.from(document.querySelectorAll("button")).find(button => button.textContent === label)!.click();
    });
    await choose("de");
    await click("リセット");
    expect(select.value).toBe("auto");
    await choose("de");
    await click("保存");
    expect(document.documentElement.lang).toBe("de");
    expect(select.options[0]?.text).toBe("Automatisch (日本語)");
    await choose("auto");
    await click("Speichern");
    expect(document.documentElement.lang).toBe("ja");
    expect(writes).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    qc.clear();
    useUiStore.setState(originalUi, true);
    w.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
