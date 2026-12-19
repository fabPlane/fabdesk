import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createUiStore } from "../stores/ui";
import { catalogs } from "./catalogs";
import { LanguageProvider, useLanguage } from "./LanguageProvider";
import { detectLanguage, htmlLanguage, languagePreference, languages } from "./locales";

test("detection respects preference order, regional tags and English fallback", () => {
  expect(detectLanguage(["sv-SE", "pt_BR", "ja-JP"])).toBe("pt");
  expect(detectLanguage([" TH-th ", "en-US"])).toBe("th");
  expect(detectLanguage(["zh-Hans-CN"])).toBe("zh");
  expect(htmlLanguage("zh")).toBe("zh-Hans");
  expect(detectLanguage(["sv", "ar"])).toBe("en");
  expect(detectLanguage([])).toBe("en");
  expect(languagePreference("constructor")).toBe("auto");
  expect(languagePreference(null)).toBe("auto");
});

test("an explicit language survives reload and can be returned to automatic detection", () => {
  let saved: string | null = null;
  const storage = {
    getItem: () => saved,
    setItem: (_key: string, value: string) => { saved = value; },
    removeItem: () => { saved = null; },
  };
  const initial = createUiStore(storage);
  expect(initial.getState().language).toBe("auto");
  initial.getState().setLanguage("ja");
  const reopened = createUiStore(storage);
  expect(reopened.getState().language).toBe("ja");
  reopened.getState().setLanguage("auto");
  expect(createUiStore(storage).getState().language).toBe("auto");
});

test("every supported language has a complete catalog", () => {
  expect(Object.keys(catalogs)).toEqual(Object.keys(languages));
  for (const catalog of Object.values(catalogs)) {
    expect(Object.keys(catalog).sort()).toEqual(Object.keys(catalogs.en).sort());
    expect(Object.values(catalog).every(value => value.trim().length > 0)).toBe(true);
  }
});

test("the desktop preference list selects the rendered language", () => {
  function Label() {
    const { t } = useLanguage();
    return <span>{t("Settings")}</span>;
  }
  expect(renderToStaticMarkup(<LanguageProvider preferred={["sv", "ja-JP"]}><Label /></LanguageProvider>))
    .toBe("<span>設定</span>");
});
