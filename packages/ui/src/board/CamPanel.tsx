import { useMemo, useState } from "react";
import { useProject, useProjectText } from "@fabdesk/client-core";
import { ToolpathPreview, type ToolpathPreviewModel } from "./ToolpathPreview";

export function camJobPrefix(files: Array<{ path: string }>): string | null {
  const job = files.find((f) => f.path.startsWith("cam/jobs/") && f.path.endsWith("/job.json"));
  if (!job) return null;
  return job.path.slice(0, job.path.length - "job.json".length);
}

export function parsePreviewModel(raw: string | null): ToolpathPreviewModel | null {
  if (!raw) return null;
  try {
    const json = JSON.parse(raw) as { model?: ToolpathPreviewModel };
    if (!json.model || !Array.isArray(json.model.operations)) return null;
    return json.model;
  } catch {
    return null;
  }
}

export function CamPanel({ projectId }: { projectId: string | null }) {
  const project = useProject(projectId);
  const files = project.data?.files ?? [];
  const prefix = camJobPrefix(files);
  const toolpaths = useProjectText(projectId, prefix ? `${prefix}toolpaths.json` : null);
  const jobText = useProjectText(projectId, prefix ? `${prefix}job.json` : null);
  const model = useMemo(() => parsePreviewModel(toolpaths.data ?? null), [toolpaths.data]);
  const stale = useMemo(() => {
    if (!jobText.data) return false;
    try {
      return Boolean((JSON.parse(jobText.data) as { stale?: boolean }).stale);
    } catch {
      return false;
    }
  }, [jobText.data]);
  const [operationId, setOperationId] = useState<string | null>(null);
  if (!projectId || !model) return null;
  return (
    <section className="m-4 rounded-xl border border-border bg-panel p-4" data-testid="cam-panel">
      <h3 className="mb-2 text-sm font-medium">3-axis toolpaths</h3>
      <div className="mb-3 flex flex-wrap gap-1">
        <button
          type="button"
          className={`rounded-md px-2 py-1 text-xs ${operationId === null ? "bg-accent text-accent-fg" : "bg-muted"}`}
          onClick={() => setOperationId(null)}
        >
          All
        </button>
        {model.operations.map((op) => (
          <button
            key={op.id}
            type="button"
            className={`rounded-md px-2 py-1 text-xs ${operationId === op.id ? "bg-accent text-accent-fg" : "bg-muted"}`}
            onClick={() => setOperationId(op.id)}
          >
            {op.title}
          </button>
        ))}
      </div>
      <ToolpathPreview model={model} operationId={operationId} stale={stale} />
    </section>
  );
}
