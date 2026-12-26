import { useState } from "react";
import { CoreHttpError, useCore, useDatasheets } from "@fabdesk/client-core";
import { DatasheetLink } from "@fabdesk/protocol";
import { DisclosureSummary } from "../components/DisclosureSummary";
import { Button, Input } from "../components/ui";
import type { DatasheetTarget } from "./ProjectPdf";

export function DatasheetPanel({ projectId, files, selected, onOpen }: {
  projectId: string;
  files: { path: string }[];
  selected: string | undefined;
  onOpen(path: string, target: DatasheetTarget): void;
}) {
  const { client, sseStatus } = useCore();
  const [open, setOpen] = useState(false);
  const list = useDatasheets(projectId, open);
  const [ref, setRef] = useState("");
  const [page, setPage] = useState("1");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const offline = sseStatus === "reconnecting" || sseStatus === "closed" || list.isPaused || (list.isError && !(list.error instanceof CoreHttpError));

  async function attach() {
    if (!list.data || busy) return;
    const link = DatasheetLink.safeParse({ ref: ref.trim(), page: Number(page), path: selected });
    if (!link.success) return setMessage("Use a reference like U1 and a whole page number from 1.");
    setBusy(true);
    try {
      await client.attachDatasheet(projectId, link.data, list.data.revision);
      setMessage("Link saved.");
    } catch (error) {
      setMessage(error instanceof CoreHttpError && error.status === 400
        ? "Check the PDF (64 MiB max) and page number." : "Could not save. Refresh and try again.");
    } finally {
      await list.refetch();
      setBusy(false);
    }
  }

  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)} className="max-h-[50%] overflow-auto border-t border-border p-3 text-xs" aria-label="Datasheet links">
    <DisclosureSummary icon="fileLayers" label="Datasheets" variant="compact" />
    {offline || list.isError ? <p role="alert">{offline ? "Offline" : "Links unavailable"} <Button size="sm" onClick={() => void list.refetch()}>Retry</Button></p>
      : selected ? <form className="grid gap-1" onSubmit={e => { e.preventDefault(); void attach(); }}>
        <span className="truncate" title={selected}>{selected}</span>
        <div className="flex gap-1">
          <Input aria-label="Component reference" placeholder="U1" value={ref} onChange={e => setRef(e.target.value)} />
          <Input aria-label="Datasheet page" type="number" min={1} step={1} value={page} onChange={e => setPage(e.target.value)} />
        </div>
        <Button size="sm" type="submit" disabled={!list.data || busy}>Link PDF page</Button>
      </form> : <p className="text-muted">Select a project PDF to link a page.</p>}
    <p role="status">{message}</p>
    {list.data?.links.map(({ ref, path, page }, index) => {
      const citation = `${ref} · ${path} · p. ${page}`;
      const missing = !files.some(file => file.path === path);
      return <div className="mt-2 break-words border-t border-border pt-2" key={index}>
        <p>{citation}</p>
        {missing ? <span>Missing from Files</span> : <Button size="sm" disabled={offline || list.isError}
          onClick={() => onOpen(path, { citation: { ref, path, page }, attempt: Date.now() })}>Open</Button>}
        <Button size="sm" variant="ghost" onClick={async () => {
          try { await navigator.clipboard.writeText(citation); setMessage("Citation copied."); }
          catch { setMessage("Clipboard unavailable."); }
        }}>Copy citation</Button>
      </div>;
    })}
  </details>;
}
