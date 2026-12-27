import { useState } from "react";
import { useBenchReport, useCoreClient } from "@fabdesk/client-core";
import { BenchReading, type BenchChange, type BenchReport } from "@fabdesk/protocol";
import { Button, Input } from "../components/ui";
import { useUiStore } from "../stores/ui";

type Props = { projectId: string; verified: boolean };
type Entry = BenchReport["entries"][number];

export function BenchChecklist(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="my-3 rounded-md border border-border p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium">Manual bench checklist · Optional</summary>
      {open && <Readings {...props} />}
    </details>
  );
}

function Readings({ projectId, verified }: Props) {
  const client = useCoreClient();
  const query = useBenchReport(projectId);
  const [draft, setDraft] = useState<{
    revision: string;
    version: string | null;
    entry?: Entry;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const report = query.data;
  const ready = verified && !query.isError && !query.isFetching && report?.projectId === projectId;
  const revision = ready ? report.revision : null;
  const changed =
    draft && ready && (draft.revision !== revision || draft.version !== report.version);

  async function save(change: BenchChange) {
    if (busy || !revision || useUiStore.getState().activeProjectId !== projectId) return;
    setBusy(true);
    setError("");
    try {
      await client.benchReport(projectId, change);
      setDraft(null);
    } catch {
      setError("Could not save. Check the current board and checklist before retrying.");
    } finally {
      await query.refetch();
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 space-y-3">
      <p>
        Local observations only. No physical certification or effect on release readiness. Enter
        both a reading and its source to compare against the inclusive limits.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <span title={revision ?? undefined}>
          {revision
            ? "board.kicad_pcb · Current saved revision " + revision.slice(0, 12)
            : query.isFetching
              ? "Checking saved revision…"
              : "Saved revision unavailable · Unknown"}
        </span>
        <Button size="sm" disabled={busy || query.isFetching} onClick={() => void query.refetch()}>
          Refresh
        </Button>
        {revision && report && !draft && (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => setDraft({ revision, version: report.version })}
          >
            Add reading
          </Button>
        )}
      </div>
      {query.isError && <p role="alert">Could not load local readings.</p>}
      {error && <p role="alert">{error}</p>}
      {revision && report?.entries.some((entry) => entry.status === "stale") && (
        <p>
          Stale readings remain saved with their original revision. “Stale” does not imply a
          previous failure. These readings cannot validate the current revision. Use{" "}
          <strong>Add reading</strong> to record a new measurement for the current revision.
        </p>
      )}
      {report?.entries.map((entry) => {
        const { label, min, max, unit, actual, source } = entry.reading;
        return (
          <article
            key={entry.id}
            className="flex flex-wrap items-center gap-2 border-t border-border pt-2"
          >
            <div className="min-w-0 flex-1 break-words">
              <strong>{label}</strong> · {revision ? entry.status : "unknown"} ·{" "}
              {revision && entry.status === "stale" ? "Earlier revision " : "Revision "}
              <span title={entry.revision}>{entry.revision.slice(0, 12)}</span>
              <p>
                Expected {min} to {max} {unit} · Observed{" "}
                {actual === undefined ? "—" : actual + " " + unit}
              </p>
              <p>{source ? "Source · " + source : "No source recorded"}</p>
            </div>
            {revision && !draft && (
              <>
                {entry.revision === revision && (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => setDraft({ revision, version: report.version, entry })}
                  >
                    Edit
                  </Button>
                )}
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm("Delete this manual reading?"))
                      void save({
                        projectId,
                        revision,
                        version: report.version,
                        action: "delete",
                        id: entry.id,
                      });
                  }}
                >
                  Delete
                </Button>
              </>
            )}
          </article>
        );
      })}
      {draft && (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (changed || !revision) return;
            const data = new FormData(event.currentTarget);
            const parsed = BenchReading.safeParse({
              label: data.get("label"),
              unit: data.get("unit"),
              min: Number(data.get("min")),
              max: Number(data.get("max")),
              ...(data.get("actual") ? { actual: Number(data.get("actual")) } : {}),
              source: data.get("source"),
            });
            if (!parsed.success) return setError(parsed.error.issues[0]!.message);
            const base = {
              projectId,
              revision: draft.revision,
              version: draft.version,
              reading: parsed.data,
            };
            void save(
              draft.entry
                ? { ...base, action: "edit", id: draft.entry.id }
                : { ...base, action: "add" },
            );
          }}
        >
          <fieldset disabled={busy} className="grid grid-cols-2 gap-2">
            <label>
              Label
              <Input
                name="label"
                required
                maxLength={120}
                defaultValue={draft.entry?.reading.label}
              />
            </label>
            <label>
              Unit
              <Input name="unit" required maxLength={24} defaultValue={draft.entry?.reading.unit} />
            </label>
            <label>
              Minimum
              <Input
                type="number"
                step="any"
                name="min"
                required
                defaultValue={draft.entry?.reading.min}
              />
            </label>
            <label>
              Maximum
              <Input
                type="number"
                step="any"
                name="max"
                required
                defaultValue={draft.entry?.reading.max}
              />
            </label>
            <label>
              Observed value
              <Input
                type="number"
                step="any"
                name="actual"
                defaultValue={draft.entry?.reading.actual}
              />
            </label>
            <label>
              Measurement source / notes
              <Input name="source" maxLength={500} defaultValue={draft.entry?.reading.source} />
            </label>
          </fieldset>
          {changed && <p role="alert">Board or checklist changed. Cancel and start a new entry.</p>}
          <Button
            type="submit"
            size="sm"
            variant="primary"
            disabled={busy || !revision || !!changed}
          >
            Save reading
          </Button>{" "}
          <Button
            size="sm"
            disabled={busy}
            onClick={() => {
              setDraft(null);
              setError("");
            }}
          >
            Cancel
          </Button>
        </form>
      )}
    </div>
  );
}
