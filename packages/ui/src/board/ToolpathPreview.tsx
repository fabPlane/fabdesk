import { FEED_COLOR, RAPID_COLOR } from "./cam-preview-model";

export type ToolpathSeg = { motion: string; x: number; y: number; z: number };
export type ToolpathOperation = { id: string; title: string; kind: string; segs: ToolpathSeg[] };
export type ToolpathPreviewModel = {
  stock: { xmin: number; xmax: number; ymin: number; ymax: number; zmin: number; zmax: number };
  part: { xmin: number; xmax: number; ymin: number; ymax: number; zmin: number; zmax: number };
  operations: ToolpathOperation[];
};

export function operationIds(model: ToolpathPreviewModel): string[] {
  return model.operations.map((o) => o.id);
}

export function segsFor(model: ToolpathPreviewModel, operationId?: string | null): ToolpathSeg[] {
  const ops = operationId ? model.operations.filter((o) => o.id === operationId) : model.operations;
  return ops.flatMap((o) => o.segs);
}

function iso(p: { x: number; y: number; z: number }): { x: number; y: number } {
  return { x: (p.x - p.y) * Math.cos(Math.PI / 6), y: (p.x + p.y) * Math.sin(Math.PI / 6) - p.z };
}

function corners(b: ToolpathPreviewModel["stock"]): Array<{ x: number; y: number; z: number }> {
  return [
    { x: b.xmin, y: b.ymin, z: b.zmin },
    { x: b.xmax, y: b.ymin, z: b.zmin },
    { x: b.xmax, y: b.ymax, z: b.zmin },
    { x: b.xmin, y: b.ymax, z: b.zmin },
    { x: b.xmin, y: b.ymin, z: b.zmax },
    { x: b.xmax, y: b.ymin, z: b.zmax },
    { x: b.xmax, y: b.ymax, z: b.zmax },
    { x: b.xmin, y: b.ymax, z: b.zmax },
  ];
}

export function projectToolpath(
  model: ToolpathPreviewModel,
  operationId?: string | null,
  width = 640,
  height = 360,
): { lines: Array<{ x1: number; y1: number; x2: number; y2: number; motion: string }>; width: number; height: number } {
  const segs = segsFor(model, operationId);
  const pts = [...corners(model.stock), ...corners(model.part), ...segs].map(iso);
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const xmin = Math.min(...xs);
  const xmax = Math.max(...xs);
  const ymin = Math.min(...ys);
  const ymax = Math.max(...ys);
  const pad = 20;
  const sx = (width - pad * 2) / Math.max(1, xmax - xmin);
  const sy = (height - pad * 2) / Math.max(1, ymax - ymin);
  const s = Math.min(sx, sy);
  const tx = (p: { x: number; y: number; z: number }) => pad + (iso(p).x - xmin) * s;
  const ty = (p: { x: number; y: number; z: number }) => pad + (iso(p).y - ymin) * s;
  const lines: Array<{ x1: number; y1: number; x2: number; y2: number; motion: string }> = [];
  let prev: ToolpathSeg | null = null;
  for (const seg of segs) {
    if (prev) {
      lines.push({
        x1: tx(prev),
        y1: ty(prev),
        x2: tx(seg),
        y2: ty(seg),
        motion: seg.motion,
      });
    }
    prev = seg;
  }
  return { lines, width, height };
}

export function ToolpathPreview({
  model,
  operationId,
  stale,
}: {
  model: ToolpathPreviewModel;
  operationId?: string | null;
  stale?: boolean;
}) {
  const { lines, width, height } = projectToolpath(model, operationId);
  const title = operationId
    ? (model.operations.find((o) => o.id === operationId)?.title ?? operationId)
    : "All operations";
  return (
    <div className="cam-toolpath-preview rounded-xl border border-border bg-panel p-3" data-testid="cam-toolpath-preview">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <p className="text-sm font-medium">{title}</p>
        <p className="text-xs text-muted">
          <span style={{ color: FEED_COLOR }}>feed</span>
          {" · "}
          <span style={{ color: RAPID_COLOR }}>rapid</span>
        </p>
      </div>
      {stale ? (
        <p className="mb-2 text-xs text-amber-600" role="status">
          G-code is stale — the part changed. Regenerate before cutting.
        </p>
      ) : null}
      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        role="img"
        aria-label={`Toolpath preview: ${title}`}
        className="max-h-80 rounded-lg bg-slate-950"
      >
        {lines.map((l, i) => (
          <line
            key={i}
            x1={l.x1}
            y1={l.y1}
            x2={l.x2}
            y2={l.y2}
            stroke={l.motion === "rapid" ? RAPID_COLOR : FEED_COLOR}
            strokeWidth={l.motion === "rapid" ? 1 : 1.6}
            opacity={l.motion === "rapid" ? 0.7 : 1}
          />
        ))}
      </svg>
      <p className="mt-2 text-xs text-muted">
        Verify this program on the machine before running. fabPlane does not stream G-code to a
        controller.
      </p>
    </div>
  );
}
