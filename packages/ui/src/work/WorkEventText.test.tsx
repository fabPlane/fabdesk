import { expect, test } from "bun:test";
import type { WorkEvent } from "@fabdesk/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { LanguageProvider } from "../i18n/LanguageProvider";
import { WorkEventText } from "./WorkEventText";

function render(locale: string, changes: Partial<WorkEvent> = {}) {
  const event: WorkEvent = {
    id: "1", kind: "pr_merged", actor: null, actorName: "Maya", number: 42,
    title: "LED", repo: "demo/board", url: "", at: "", ...changes,
  };
  return renderToStaticMarkup(
    <LanguageProvider preferred={[locale]}><WorkEventText event={event} /></LanguageProvider>,
  );
}

test("Work events keep emphasis while the catalog controls verb placement", () => {
  expect(render("en")).toBe("<b>Maya</b> merged #42 <em>LED</em>");
  for (const [locale, verb] of [["ja", "マージ"], ["ko", "병합"], ["hi", "मर्ज"]] as const) {
    const text = render(locale);
    expect(text).toContain("<b>Maya</b>");
    expect(text).toContain("#42");
    expect(text).toContain("<em>LED</em>");
    expect(text.indexOf(verb)).toBeGreaterThan(text.indexOf("</em>"));
  }
});

test("Work event values stay literal even when they resemble slots or markup", () => {
  expect(render("en", { kind: "commit", actorName: "{title}", title: "<img> {actor} $&" }))
    .toBe("<b>{title}</b> pushed <em>&lt;img&gt; {actor} $&amp;</em>");
  expect(render("en", { kind: "review", review: "approved" })).toContain("approved #42");
  expect(render("en", { kind: "review", review: "changes_requested" })).toContain("requested changes on #42");
});
