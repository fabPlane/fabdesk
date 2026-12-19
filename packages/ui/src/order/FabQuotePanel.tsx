import { useFabQuoteHistory, useRecordFabQuote } from "@fabdesk/client-core";
import { RecordFabQuote, sameFabQuoteRevision, type FabQuote, type FabQuoteRevision } from "@fabdesk/protocol";
import { useState, type FormEvent } from "react";
import { Button } from "../components/ui";

const fieldClass = "w-full rounded border border-border bg-panel-2 px-2 py-1.5";

export function FabQuotePanel({ projectId }: { projectId: string }) {
  const [archive, setArchive] = useState<string>();
  const [editing, setEditing] = useState<FabQuoteRevision | null>(null);
  const [validationError, setValidationError] = useState<string>();
  const history = useFabQuoteHistory(projectId, archive);
  const record = useRecordFabQuote(projectId);
  const current = history.isFetching || history.isError ? null : history.data?.currentRevision ?? null;
  const canSave = !!editing && !!current && sameFabQuoteRevision(editing, current);
  const selected = archive ?? history.data?.currentRevision?.archivePath ?? history.data?.archivePaths[0] ?? "";
  const archives = history.data?.archivePaths ?? [];

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || !editing || record.isPending) return;
    const form = new FormData(event.currentTarget);
    const parsed = RecordFabQuote.safeParse({
      revision: editing,
      quantity: Number(form.get("quantity")),
      amount: form.get("amount"),
      currency: form.get("currency"),
      leadTime: form.get("leadTime"),
      options: form.get("options"),
    });
    if (!parsed.success) {
      setValidationError(parsed.error.issues[0]?.message ?? "Review the quote fields.");
      return;
    }
    setValidationError(undefined);
    record.mutate(parsed.data, { onSuccess: () => setEditing(null) });
  }

  return (
    <section className="mt-6 space-y-3 rounded-lg border border-border p-4" aria-labelledby="fab-quote-title">
      <h2 id="fab-quote-title" className="font-semibold">JLCPCB quote history</h2>
      <p className="text-sm text-muted">
        Record bare PCB prices you see in JLCPCB. Use the exact ZIP you sent for pricing.
        FabDesk does not upload files, fetch live prices or place orders here. Matching files do not guarantee a price is still valid.
      </p>
      {archives.length > 0 && <label className="block text-sm">
        Fabrication ZIP
        <select className={fieldClass} value={selected} disabled={record.isPending} onChange={event => setArchive(event.target.value)}>
          {selected && !archives.includes(selected) && <option value={selected}>Unavailable: {selected}</option>}
          {archives.map(path => <option key={path} value={path}>{path}</option>)}
        </select>
      </label>}
      {history.isFetching ? <p role="status" className="text-sm text-muted">Checking the saved PCB and ZIP…</p> : history.isError ?
        <p role="alert" className="text-sm text-danger">Could not check quote history. <button className="underline" onClick={() => void history.refetch()}>Retry</button></p> :
        current ? <p className="text-xs text-muted" title={`PCB SHA-256: ${current.boardSha256}; ZIP SHA-256: ${current.archiveSha256}`}>
          Saved PCB {current.boardSha256.slice(0, 12)} · ZIP {current.archiveSha256.slice(0, 12)}
        </p> : <p className="text-sm text-muted">{history.data?.unavailableReason}</p>}
      {!editing && <Button type="button" size="sm" disabled={!current} onClick={() => {
        if (!current) return;
        record.reset();
        setValidationError(undefined);
        setEditing(current);
      }}>Record vendor quote</Button>}
      {editing && <form className="space-y-2" onSubmit={submit}>
        <p className="text-xs text-muted">Recording against {editing.archivePath} ({editing.archiveSha256.slice(0, 12)}).</p>
        {!canSave && !history.isFetching && <p role="alert" className="text-sm text-danger">
          This PCB or ZIP no longer matches the recording. Recheck the vendor quote before starting a new entry.
        </p>}
        <div className="grid gap-2 sm:grid-cols-3">
          <label className="text-sm">Board quantity<input name="quantity" required type="number" min="1" max="1000000" className={fieldClass} /></label>
          <label className="text-sm">Total quoted price<input name="amount" required inputMode="decimal" placeholder="12.50" maxLength={14} className={fieldClass} /></label>
          <label className="text-sm">Currency code<input name="currency" required defaultValue="USD" maxLength={3} className={fieldClass} /></label>
        </div>
        <label className="block text-sm">Vendor lead time<input name="leadTime" required maxLength={80} placeholder="e.g. 3–5 business days for fabrication" className={fieldClass} /></label>
        <label className="block text-sm">Quote options and price basis<input name="options" required maxLength={240} placeholder="e.g. 4 layers, 1.6 mm, ENIG; excludes shipping and tax" className={fieldClass} /></label>
        {(validationError || record.isError) && <p role="alert" className="text-sm text-danger">{validationError ?? String(record.error?.message)}</p>}
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={!canSave || record.isPending}>Save quote</Button>
          <Button type="button" size="sm" variant="ghost" disabled={record.isPending} onClick={() => setEditing(null)}>Cancel</Button>
        </div>
      </form>}
      {!!history.data?.quotes.length && <FabQuoteTable quotes={history.data.quotes} current={current} checking={history.isFetching} />}
    </section>
  );
}

export function FabQuoteTable({ quotes, current, checking }: {
  quotes: FabQuote[];
  current: FabQuoteRevision | null;
  checking: boolean;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <caption className="sr-only">Most recent recorded JLCPCB quotes</caption>
        <thead className="text-muted"><tr>
          <th scope="col" className="pr-3">Qty</th>
          <th scope="col" className="pr-3">Quoted total</th>
          <th scope="col" className="pr-3">Lead time</th>
          <th scope="col" className="pr-3">Quote options</th>
          <th scope="col">Package / recorded</th>
        </tr></thead>
        <tbody>{quotes.map(quote => {
          const status = checking ? "Checking files" : !current ? "Match unverified" :
            sameFabQuoteRevision(current, quote.revision) ? "Matches selected files" :
            quote.revision.boardSha256 !== current.boardSha256 ? "Earlier PCB revision" :
            quote.revision.archivePath !== current.archivePath ? "Different ZIP selected" : "ZIP has changed";
          return <tr key={quote.id} className="border-t border-border align-top">
            <td className="py-2 pr-3">{quote.quantity}</td>
            <td className="py-2 pr-3 whitespace-nowrap">{quote.currency} {quote.amount}</td>
            <td className="py-2 pr-3">{quote.leadTime}</td>
            <td className="py-2 pr-3">{quote.options}</td>
            <td className="py-2">
              <div>{status}</div>
              <div className="break-all text-xs text-muted" title={`PCB SHA-256: ${quote.revision.boardSha256}; ZIP SHA-256: ${quote.revision.archiveSha256}`}>
                {quote.revision.archivePath} · {quote.revision.archiveSha256.slice(0, 12)}
              </div>
              <time className="text-xs text-muted" dateTime={quote.recordedAt}>{quote.recordedAt.slice(0, 10)} UTC</time>
            </td>
          </tr>;
        })}</tbody>
      </table>
    </div>
  );
}
