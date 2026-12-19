import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { catalogs } from "./catalogs";
import { LanguageProvider, useLanguage } from "./LanguageProvider";
import { detectLanguage, htmlLanguage, languagePreference, languages, savedOn } from "./locales";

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

test("Traditional Chinese skips the Simplified catalog unless explicitly requested", () => {
  for (const tag of ["zh-TW", "zh_HK", "zh-MO", "zh-Hant", "zh-Hant-CN"]) {
    expect(detectLanguage([tag])).toBe("en");
    expect(detectLanguage([tag, "ja-JP"])).toBe("ja");
  }
  expect(detectLanguage(["zh-Hans-TW"])).toBe("zh");
});

test("every supported language has a complete catalog", () => {
  expect(Object.keys(catalogs)).toEqual(Object.keys(languages));
  for (const catalog of Object.values(catalogs)) {
    expect(catalog["home.savedOn"].split("{date}")).toHaveLength(2);
    expect(Object.keys(catalog).sort()).toEqual(Object.keys(catalogs.en).sort());
    expect(Object.values(catalog).every(value => value.trim().length > 0)).toBe(true);
  }
});

test("the desktop preference list selects the rendered language", () => {
  function Label() {
    const { t } = useLanguage();
    return <span>{t("settings.title")}</span>;
  }
  expect(renderToStaticMarkup(<LanguageProvider preferred={["sv", "ja-JP"]}><Label /></LanguageProvider>))
    .toBe("<span>設定</span>");
});

test("the regional date can come before or after the translated text", () => {
  const date = new Date(2026, 11, 19);
  const regional = date.toLocaleDateString();
  expect(savedOn(catalogs.en["home.savedOn"], date)).toBe(`Saved ${regional}`);
  expect(savedOn(catalogs.ja["home.savedOn"], date)).toBe(`${regional}に保存`);
});

test("translations retain the placeholders needed for Work events and repository actions", () => {
  const slots = (value: string) => value.match(/\{\w+\}/g)?.sort() ?? [];
  for (const catalog of Object.values(catalogs)) {
    for (const key of Object.keys(catalogs.en) as (keyof typeof catalogs.en)[]) {
      if (catalogs.en[key].includes("{")) expect(slots(catalog[key])).toEqual(slots(catalogs.en[key]));
    }
  }
});
