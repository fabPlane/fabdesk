import type { Message } from "../i18n/catalogs";

// Both cmdk and the canvas filter search the value, even when the visible label differs.
export function commandValues(t: (key: Message) => string) {
  return {
    home: `close project return home open different project ${t("nav.home")}`,
    chat: `new chat conversation ${t("chat.new")} ${t("chat.newConversation")}`,
    settings: `settings ${t("settings.title")}`,
    finish: `finish it ${t("palette.finish")}`,
    route: `route board ${t("palette.route")}`,
    drc: `run drc ${t("palette.drc")}`,
    render: `render board ${t("palette.render")}`,
    stencil: `export solder stencil ${t("palette.stencil")}`,
    laser: `export laser cut stencil mylar lightburn ${t("palette.laser")}`,
    ask: `ask fabplane assistant finish it ${t("palette.ask")}`,
    pin: `pin unpin thread chat conversation ${t("palette.pin")}`,
    branch: `branch thread chat conversation ${t("palette.branch")}`,
    sketch: `open sketch pad drawing ${t("palette.sketch")}`,
    news: `whats new release notes ${t("palette.news")}`,
    inventory: `parts inventory ${t("nav.inventory")}`,
    dashboard: `open fabplane dashboard ${t("palette.dashboard")}`,
    sidebar: `toggle sidebar browse projects & conversations ${t("nav.conversations")} ${t("palette.browse")} ${t("palette.sidebar")}`,
    panel: `toggle board panel switch canvas / conversation ${t("palette.switch")} ${t("palette.panel")}`,
  };
}
