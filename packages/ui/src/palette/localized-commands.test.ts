import { expect, test } from "bun:test";
import { catalogs } from "../i18n/catalogs";
import { commandValues } from "./localized-commands";

test("command search includes translated labels and English aliases in both layouts", () => {
  for (const catalog of Object.values(catalogs)) {
    const values = commandValues(key => catalog[key]);
    expect(values.home).toContain(catalog["nav.home"]);
    expect(values.chat).toContain(catalog["chat.new"]);
    expect(values.chat).toContain(catalog["chat.newConversation"]);
    expect(values.settings).toContain(catalog["settings.title"]);
    expect(values.settings).toContain("settings");
    expect(values.finish).toContain("finish it");
    expect(values.finish).toContain(catalog["palette.finish"]);
    expect(values.inventory).toContain(catalog["nav.inventory"]);
    expect(values.sidebar).toContain(catalog["palette.browse"]);
    expect(values.panel).toContain(catalog["palette.switch"]);
  }
});
