import type { summarizeModelWarnings } from "./model-warnings";

export function PartSources({
  sources,
  coverage,
}: Pick<ReturnType<typeof summarizeModelWarnings>, "sources" | "coverage">) {
  if (!sources.length) return null;
  return (
    <div className="fd-part-sources">
      {!!coverage?.assigned && (
        <div>
          <strong>Board library</strong>
          <span>
            {coverage.assigned} {coverage.assigned === 1 ? "body" : "bodies"}
          </span>
        </div>
      )}
      {sources.map(({ kind, provider, refs, url }) => (
        <div key={url} title={url}>
          <strong>{provider}</strong>
          <span>{kind === "Family" ? "Family example" : kind}</span>
          <div>{refs.join(", ")}</div>
        </div>
      ))}
      {sources.some((s) => s.kind === "Candidate") && (
        <p>
          Suggested match. Confirm the exact part and mounting dimensions before ordering.
        </p>
      )}
      {sources.some((s) => s.kind === "Illustration") && (
        <p>Illustrations use example parts because the pad layout is missing. Dimensions and fit are unverified.</p>
      )}
      {sources.some((s) => s.kind === "Community") && (
        <p>Community CAD uses nominal socket height. Verify the installed module and headers.</p>
      )}
      {sources.some((s) => s.kind === "Family") && (
        <p>Family models illustrate the package. Verify the ordered part against its drawing.</p>
      )}
    </div>
  );
}
