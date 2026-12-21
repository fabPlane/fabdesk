import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { FabQuote, FabQuoteRevision } from "@fabdesk/protocol";
import { FabQuoteTable } from "./FabQuotePanel";

const revision: FabQuoteRevision = {
  boardSha256: "a".repeat(64),
  archivePath: "exports/fabrication.zip",
  archiveSha256: "b".repeat(64),
};
const quote: FabQuote = {
  id: "sample", revision, quantity: 10, amount: "12.50", currency: "USD",
  leadTime: "3–5 business days", options: "4 layers, ENIG",
  recordedAt: "2026-12-02T08:15:00Z",
};

test("shows vendor price, quantity and lead time only as a recorded quote", () => {
  const html = renderToStaticMarkup(<FabQuoteTable quotes={[quote]} current={revision} checking={false} />);
  expect(html).toContain("USD 12.50");
  expect(html).toContain("3–5 business days");
  expect(html).toContain("Matches selected files");
});

test("separates changed board, changed ZIP, different ZIP, and unverified states", () => {
  const view = (current: FabQuoteRevision | null, checking = false) =>
    renderToStaticMarkup(<FabQuoteTable quotes={[quote]} current={current} checking={checking} />);
  expect(view({ ...revision, boardSha256: "c".repeat(64) })).toContain("Earlier PCB revision");
  expect(view({ ...revision, archiveSha256: "d".repeat(64) })).toContain("ZIP has changed");
  expect(view({ ...revision, archivePath: "exports/alternate-gerbers.zip" })).toContain("Different ZIP selected");
  expect(view(null)).toContain("Match unverified");
  expect(view(revision, true)).toContain("Checking files");
  expect(view(revision, true)).not.toContain("Matches selected files");
});
