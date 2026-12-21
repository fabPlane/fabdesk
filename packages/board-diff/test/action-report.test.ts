import { describe, expect, test } from "bun:test";
import { COMMENT_MARKER, buildBoardReports, code, detailBox, findStickyComment, renderMarkdown } from "../src/action/report";

const part = (ref: string, x: number, y: number, value = "1k") => `(footprint "Lib:Part"
    (layer "F.Cu")
    (at ${x} ${y} 0)
    (property "Reference" "${ref}" (at 0 0 0))
    (property "Value" "${value}" (at 0 0 0))
    (pad "1" smd rect (at -1 0) (size 1 1) (layers "F.Cu") (net 1 "SIG"))
    (pad "2" smd rect (at 1 0) (size 1 1) (layers "F.Cu") (net 2 "GND"))
  )`;
const pcb = (parts: string[], extra = "") => `(kicad_pcb
  (version 20241201)
  (net 0 "") (net 1 "SIG") (net 2 "GND")
  ${parts.join("\n  ")}
  ${extra}
  (gr_rect (start 0 0) (end 100 80) (stroke (width 0.1)) (layer "Edge.Cuts"))
)`;
const track = (x1: number, y1: number, x2: number, y2: number) => `(segment (start ${x1} ${y1}) (end ${x2} ${y2}) (width 0.25) (layer "F.Cu") (net 1))`;

describe("buildBoardReports", () => {
  test("a modified board gets a headline, before/after drawings and a detail crop of a small change", () => {
    const [report] = buildBoardReports([{
      path: "hw/main.kicad_pcb",
      status: "modified",
      before: pcb([part("R1", 10, 10), part("R2", 60, 60)], track(10, 10, 14, 10)),
      after: pcb([part("R1", 13, 14), part("R2", 60, 60)], track(10, 10, 14, 12)),
    }]);
    expect(report).toMatchObject({ slug: "hw-main", hasDesignChange: true, status: "modified" });
    expect(report!.headline).toBe("1 part moved · tracks +1 / −1");
    expect(report!.parts).toHaveLength(1);
    expect(Object.keys(report!.images).sort()).toEqual(["after", "before", "detail-after", "detail-before"]);
    expect(report!.images.after).toContain("<svg");
  });

  test("a board whose text changed but whose design did not is reported without drawings", () => {
    const text = pcb([part("R1", 10, 10)]);
    const [report] = buildBoardReports([{ path: "a.kicad_pcb", status: "modified", before: text, after: `${text}\n` }]);
    expect(report).toMatchObject({ hasDesignChange: false, images: {} });
  });

  test("added, removed and unreadable boards", () => {
    const text = pcb([part("R1", 10, 10)]);
    const [added, removed, broken] = buildBoardReports([
      { path: "new.kicad_pcb", status: "added", after: text },
      { path: "old.kicad_pcb", status: "removed", before: text },
      { path: "bad.kicad_pcb", status: "modified", before: text, after: "(kicad_pcb (version 1)" },
    ]);
    expect(added!.headline).toBe("New board · 1 part · 0 tracks · 0 vias");
    expect(Object.keys(added!.images)).toEqual(["after"]);
    expect(removed).toMatchObject({ headline: "Board removed", images: {}, previousSize: { width: 100, height: 80 } });
    expect(broken).toMatchObject({ headline: "Could not read this board", images: {} });
    expect(broken!.error).toBeTruthy();
  });

  test("an outline-only change still counts as a design change", () => {
    const before = pcb([part("R1", 10, 10)]);
    const [report] = buildBoardReports([{ path: "a.kicad_pcb", status: "modified", before, after: before.replace("(end 100 80)", "(end 120 80)") }]);
    expect(report).toMatchObject({ hasDesignChange: true, headline: "Outline changed", size: { width: 120, height: 80 }, previousSize: { width: 100, height: 80 } });
  });

  test("an internal cutout that keeps the outer size is a design change with drawings", () => {
    const before = pcb([part("R1", 10, 10)]);
    const cutout = `(gr_rect (start 40 30) (end 50 40) (stroke (width 0.1)) (layer "Edge.Cuts"))`;
    const [report] = buildBoardReports([{ path: "a.kicad_pcb", status: "modified", before, after: pcb([part("R1", 10, 10)], cutout) }]);
    expect(report).toMatchObject({ hasDesignChange: true, headline: "Outline changed", size: { width: 100, height: 80 } });
    expect(report!.previousSize).toBeUndefined();
    expect(Object.keys(report!.images).sort()).toEqual(["after", "before", "detail-after", "detail-before"]);
    expect(report!.images.after).toContain("data-board-outline-change");
    expect(report!.images.before).not.toContain("data-board-outline-change");

    const [circle] = buildBoardReports([{
      path: "b.kicad_pcb",
      status: "modified",
      before: pcb([part("R1", 10, 10)], track(10, 10, 14, 10)),
      after: pcb([part("R1", 10, 10)], `${track(10, 10, 14, 12)} (gr_circle (center 50 40) (end 53 40) (stroke (width 0.1)) (layer "Edge.Cuts"))`),
    }]);
    expect(circle!.headline).toBe("tracks +1 / −1 · outline changed");
  });

  test("the same outline redrawn with other primitives or on another sheet position is not a change", () => {
    const rect = pcb([part("R1", 10, 10)]);
    const lines = rect.replace(
      /\(gr_rect[^\n]*/,
      [[100, 80, 0, 80], [0, 0, 100, 0], [100, 0, 100, 80], [0, 80, 0, 0]]
        .map(([x1, y1, x2, y2]) => `(gr_line (start ${x1} ${y1}) (end ${x2} ${y2}) (stroke (width 0.1)) (layer "Edge.Cuts"))`).join("\n  "),
    );
    expect(lines).not.toContain("gr_rect");
    const [redrawn] = buildBoardReports([{ path: "a.kicad_pcb", status: "modified", before: rect, after: lines }]);
    expect(redrawn).toMatchObject({ hasDesignChange: false, images: {} });
  });

  test("slugs stay unique when two paths collapse to the same name", () => {
    const text = pcb([]);
    const slugs = buildBoardReports([
      { path: "a/b.kicad_pcb", status: "added", after: text },
      { path: "a b.kicad_pcb", status: "added", after: text },
    ]).map((r) => r.slug);
    expect(slugs).toEqual(["a-b", "a-b-2"]);
  });
});

describe("detailBox", () => {
  const frame = { minX: 0, minY: 0, maxX: 100, maxY: 80 };
  test("crops around a small change and skips a change that spans the board", () => {
    const box = detailBox({ minX: 10, minY: 10, maxX: 14, maxY: 12 }, frame)!;
    expect(box.maxX - box.minX).toBeGreaterThanOrEqual(8);
    expect(box.minX).toBeLessThan(10);
    expect(detailBox({ minX: 5, minY: 5, maxX: 90, maxY: 70 }, frame)).toBeNull();
    expect(detailBox(null, frame)).toBeNull();
  });
});

describe("renderMarkdown", () => {
  const reports = buildBoardReports([{
    path: "hw/main.kicad_pcb",
    status: "modified",
    before: pcb([part("R1", 10, 10)]),
    after: pcb([part("R1", 13, 14, "@octocat <img src=x> | `boom`")]),
  }]);

  test("embeds published drawings and keeps the marker for the sticky comment", () => {
    const body = renderMarkdown(reports, { base: "a".repeat(40), head: "b".repeat(40), imageUrl: (r, name) => `https://example.test/${r.slug}/${name}.png` });
    expect(body.startsWith(COMMENT_MARKER)).toBe(true);
    expect(body).toContain("`aaaaaaaaaa` → `bbbbbbbbbb`");
    expect(body).toContain('<img src="https://example.test/hw-main/before.png" alt="Before" width="420">');
    expect(body).toContain("Detail · after");
  });

  test("text from the board file cannot break out of inline code", () => {
    const body = renderMarkdown(reports);
    expect(body).toContain("`@octocat <img src=x> boom`");
    expect(body).not.toContain("| `boom`");
  });

  test("without published drawings it points at the artifact instead", () => {
    const body = renderMarkdown(reports, { artifactNote: "See the artifact." });
    expect(body).toContain("See the artifact.");
    expect(body).not.toContain("<img src=\"http");
  });

  test("no changed files", () => {
    expect(renderMarkdown([])).toContain("No board files changed.");
  });
});

test("code() strips backticks, pipes and newlines and truncates", () => {
  expect(code("a`b|c\nd")).toBe("`a b c d`");
  expect(code("x".repeat(100), 10)).toBe("`xxxxxxxxx…`");
  expect(code("")).toBe("");
});

describe("findStickyComment", () => {
  test("picks the comment that starts with the marker, preferring a bot's", () => {
    const quoted = { id: 1, body: `> ${COMMENT_MARKER}\n> quoted`, user: { type: "User" } };
    const human = { id: 2, body: `${COMMENT_MARKER}\npasted by hand`, user: { type: "User" } };
    const bot = { id: 3, body: `${COMMENT_MARKER}\n## PCB diff`, user: { type: "Bot" } };
    expect(findStickyComment([quoted, human, bot])?.id).toBe(3);
    expect(findStickyComment([quoted, human])?.id).toBe(2);
    expect(findStickyComment([quoted, { id: 4, body: null }])).toBeUndefined();
  });
});

test("a board stored in Git LFS gets a clear error instead of a parse failure", () => {
  const pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 123\n";
  const [report] = buildBoardReports([{ path: "lfs.kicad_pcb", status: "added", after: pointer }]);
  expect(report).toMatchObject({ headline: "Could not read this board", hasDesignChange: true });
  expect(report!.error).toContain("Git LFS");
});
