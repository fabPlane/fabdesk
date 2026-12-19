// Keep the order, native names and Chinese script in sync with fabplane.com.
export const languages = {
  en: "English", ja: "日本語", de: "Deutsch", es: "Español", fr: "Français",
  zh: "中文", ko: "한국어", pt: "Português", it: "Italiano", pl: "Polski",
  hi: "हिन्दी", th: "ไทย",
} as const;

export type Locale = keyof typeof languages;
export type LanguagePreference = Locale | "auto";

export function languagePreference(value: unknown): LanguagePreference {
  return typeof value === "string" && Object.hasOwn(languages, value) ? value as Locale : "auto";
}

export function detectLanguage(preferred: readonly string[]): Locale {
  for (const tag of preferred) {
    const locale = languagePreference(tag.trim().toLowerCase().split(/[-_]/)[0]);
    if (locale !== "auto") return locale;
  }
  return "en";
}

export function htmlLanguage(locale: Locale) {
  return locale === "zh" ? "zh-Hans" : locale;
}
