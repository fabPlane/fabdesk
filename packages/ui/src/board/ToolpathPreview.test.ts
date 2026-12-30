import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { camJobPrefix, parsePreviewModel } from "./CamPanel";
import { projectToolpath, segsFor, ToolpathPreview, type ToolpathPreviewModel } from "./ToolpathPreview";

const model: ToolpathPreviewModel = {
  stock: { xmin: -12, xmax: 92, ymin: -12, ymax: 72, zmin: 0, zmax: 10 },
  part: { xmin: 0, xmax: 80, ymin: 0, ymax: 60, zmin: 0, zmax: 8 },
  operations: [
    {
      id: "op-face",
      title: "Face stock to part top",
      kind: "face",
      segs: [
        { motion: "rapid", x: 0, y: 0, z: 8 },
        { motion: "feed", x: 70, y: 0, z: 0 },
      ],
    },
    {
      id: "op-contour",
      title: "Outer profile with tabs",
      kind: "contour",
      segs: [
        { motion: "rapid", x: -3, y: -3, z: 8 },
        { motion: "feed", x: 83, y: -3, z: -8 },
      ],
    },
  ],
};

describe("ToolpathPreview", () => {
  test("projects feed vs rapid lines and isolates one operation", () => {
    expect(segsFor(model).length).toBe(4);
    expect(segsFor(model, "op-face").length).toBe(2);
    const all = projectToolpath(model);
    const face = projectToolpath(model, "op-face");
    expect(all.lines.length).toBeGreaterThan(face.lines.length);
    expect(face.lines.some((l) => l.motion === "feed")).toBe(true);
  });

  test("renders the safety label and stale banner", () => {
    const html = renderToStaticMarkup(
      createElement(ToolpathPreview, { model, operationId: "op-contour", stale: true }),
    );
    expect(html).toContain("cam-toolpath-preview");
    expect(html).toContain("Outer profile with tabs");
    expect(html).toContain("stale");
    expect(html).toContain("does not stream G-code");
    expect(html).toContain("stroke=");
  });

  test("CamPanel helpers pick the job folder and parse toolpaths.json", () => {
    expect(camJobPrefix([{ path: "cam/jobs/bracket/job.json" }])).toBe("cam/jobs/bracket/");
    expect(parsePreviewModel(null)).toBeNull();
    expect(parsePreviewModel(JSON.stringify({ model }))?.operations).toHaveLength(2);
  });
});
