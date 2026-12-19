// Keep the order, native names and Chinese script in sync with fabplane.com.
export const languages = {
  en: "English", ja: "日本語", de: "Deutsch", es: "Español", fr: "Français",
  zh: "简体中文", ko: "한국어", pt: "Português", it: "Italiano", pl: "Polski",
  hi: "हिन्दी", th: "ไทย",
} as const;

export type Locale = keyof typeof languages;
export type LanguagePreference = Locale | "auto";

export function languagePreference(value: unknown): LanguagePreference {
  return typeof value === "string" && Object.hasOwn(languages, value) ? value as Locale : "auto";
}

export function detectLanguage(preferred: readonly string[]): Locale {
  for (const tag of preferred) {
    const [base, ...parts] = tag.trim().toLowerCase().split(/[-_]/);
    // Only Simplified Chinese is available. Prefer the next language over the wrong script.
    if (base === "zh" && (parts[0] === "hant" ||
      (parts[0] !== "hans" && ["hk", "mo", "tw"].includes(parts[0] ?? "")))) continue;
    const locale = languagePreference(base);
    if (locale !== "auto") return locale;
  }
  return "en";
}

export function htmlLanguage(locale: Locale) {
  return locale === "zh" ? "zh-Hans" : locale;
}

/** The message follows the UI language, while the date follows system regional settings. */
export function savedOn(template: string, date: Date): string {
  return template.replace("{date}", date.toLocaleDateString());
}
