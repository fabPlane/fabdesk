import type { Message } from "../i18n/catalogs";

// Both cmdk and the canvas filter search the value, even when the visible label differs.
export function commandValues(t: (key: Message) => string) {
  return {
    home: `close project return home open different project ${t("nav.home")}`,
    chat: `new chat conversation ${t("chat.new")} ${t("chat.newConversation")}`,
    settings: `settings ${t("settings.title")}`,
  };
}
