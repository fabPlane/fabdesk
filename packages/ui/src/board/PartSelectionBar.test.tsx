import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PartSelectionBar } from "./PartSelectionBar";

function renderSelection(notice?: string) {
  return renderToStaticMarkup(
    <PartSelectionBar reference="D4" references={notice ? ["D1"] : ["D4"]}
      notice={notice} onSelect={() => {}} onClear={() => {}} />
  );
}

test("missing sheet references stay selected but cannot be reselected", () => {
  const html = renderSelection("D4 is not present in this view");
  const option = html.match(/<option [^>]*>D4<\/option>/)?.[0] ?? "";
  expect(option).toContain("selected");
  expect(option).toContain("disabled");
  expect(html).toContain("D4 is not present in this view");
  expect(html).not.toContain("fd-selection-announcement");
});

test("a valid selection is announced without repeating the visible picker", () => {
  const html = renderSelection();
  expect(html).toContain('role="status" class="fd-selection-announcement"');
  expect(html).toContain("D4 selected across views");
  expect(html.match(/>D4<\/option>/g)).toHaveLength(1);
});
