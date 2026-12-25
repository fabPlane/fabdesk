import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SvgViewer } from "./SvgViewer";

test("drawings without a viewBox never become renderer markup", () => {
  const svg = '<svg width="80" height="40"><text>drawing-only-marker</text></svg>';
  const html = renderToStaticMarkup(<SvgViewer svg={svg} />);
  expect(html).toContain("fd-svg-host");
  expect(html).not.toContain("drawing-only-marker");
});
