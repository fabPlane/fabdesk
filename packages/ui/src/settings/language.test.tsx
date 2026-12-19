import { expect, test } from "bun:test";
import { act } from "react";
import { QueryClient } from "@tanstack/react-query";
import { CoreClient, CoreProvider } from "@fabdesk/client-core";
import { Settings } from "@fabdesk/protocol";
// @ts-expect-error The test-only root jsdom dependency has no type declarations.
import { JSDOM } from "jsdom";
import { LANGUAGE_KEY, LanguageProvider } from "../i18n/LanguageProvider";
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
    if (init?.method === "PATCH") return Response.json({ error: "Test patch failed" }, { status: 400 });
    return Response.json(String(url).endsWith("/settings") ? settings : {});
  } });
  try {
    let preferred = ["ja-JP"];
    useUiStore.setState({ settingsOpen: true, settingsSection: "appearance" });
    await act(async () => root.render(
      <CoreProvider client={client} queryClient={qc} subscribe={() => ({ close() {} })}>
        <LanguageProvider preferred={preferred} refreshLanguages={async () => preferred}><SettingsDialog /></LanguageProvider>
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
    expect(document.documentElement.lang).toBe("de");
    expect(w.localStorage.getItem(LANGUAGE_KEY)).toBeNull();
    await click("Zurücksetzen");
    expect(document.documentElement.lang).toBe("ja");
    expect(select.value).toBe("auto");
    await choose("de");
    await click("Speichern");
    expect(document.querySelector('[role="status"]')?.textContent).toBe("Gespeichert");
    expect(w.localStorage.getItem(LANGUAGE_KEY)).toBe("de");
    expect(document.documentElement.lang).toBe("de");
    expect(select.options[0]?.text).toBe("Automatisch (日本語)");
    preferred = ["fr-CA"];
    await act(async () => { w.dispatchEvent(new w.Event("focus")); });
    expect(document.documentElement.lang).toBe("de");
    expect(select.options[0]?.text).toBe("Automatisch (Français)");
    await choose("auto");
    expect(document.querySelector('[role="status"]')).toBeNull();
    await click("Enregistrer");
    expect(w.localStorage.getItem(LANGUAGE_KEY)).toBe("auto");
    expect(document.documentElement.lang).toBe("fr");
    preferred = ["ja-JP"];
    await act(async () => { w.dispatchEvent(new w.Event("languagechange")); });
    expect(document.documentElement.lang).toBe("ja");
    expect(writes).toEqual([]);

    // A second tab changes the preference while this dialog is open.
    w.localStorage.setItem(LANGUAGE_KEY, "es");
    await act(async () => { w.dispatchEvent(new w.StorageEvent("storage", { key: LANGUAGE_KEY })); });
    expect(document.documentElement.lang).toBe("es");
    expect(select.value).toBe("es");
    expect(Array.from(document.querySelectorAll("button")).find(b => b.textContent === "Guardar")?.disabled).toBe(true);
    expect(document.querySelector('[role="status"]')).toBeNull();

    // A failed core patch leaves the local language saved and the theme resettable.
    await choose("en");
    await act(async () => { document.querySelector<HTMLInputElement>('input[value="plain-dark"]')!.click(); });
    await click("Save");
    await act(async () => { await Bun.sleep(10); });
    expect(writes).toHaveLength(1);
    expect(w.localStorage.getItem(LANGUAGE_KEY)).toBe("en");
    expect(document.querySelector('[role="status"]')).toBeNull();
    await click("Reset");
    expect(select.value).toBe("en");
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
