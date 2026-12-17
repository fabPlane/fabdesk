import { Spinner } from "../components/ui";

export function ModelTransfers({ rows }: { rows: readonly string[] }) {
  return (
    <details className="fd-preview-model-notes fd-model-transfers" data-info open>
      <summary>
        <Spinner /> 3D models <span>{rows.length} active</span>
      </summary>
      <ul aria-live="polite" aria-label="3D model activity">
        {rows.map((row, i) => {
          const [stage, refs, part, source] = row.split(" · ");
          return (
            <li key={i}>
              <strong>{part}</strong>
              <span>{stage}</span>
              <small>
                {refs} · {source}
              </small>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
