import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCore, sortImportedBoards, importedBoardLabel, isBackupBoard, type ImportedBoardSort } from "@fabdesk/client-core";
import { parsePublicGitHubUrl, type GitHubBoardRevision } from "@fabdesk/protocol";
import { Select, Button, Dialog, Input } from "../components/ui";
import { Icon } from "../components/Icon";
import { ErrorNotice } from "../components/ErrorNotice";
import { useUiStore } from "../stores/ui";

/** Mounted only while open, so canceled names and locations never leak into the next project. */
function repoNameFromUrl(url: string): string {
  try { return parsePublicGitHubUrl(url).repo; } catch { return ""; }
}

/** The last segment of a folder path on either platform, as the suggested project name. */
export function folderName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
}

type Mode = "create" | "github" | "disk";

export function CreateProjectDialog({ onClose, onCreated, initialMode = "create", initialUrl = "", githubBoard, purpose = "import" }: { onClose: () => void; onCreated: (id: string) => void; initialMode?: Mode; /** Prefills the GitHub address, for importing a repository picked elsewhere. */ initialUrl?: string; githubBoard?: GitHubBoardRevision; /** `share`: the person wants the repository on the web; after the copy, its sharing settings open. */ purpose?: "import" | "share" }) {
  const { client, host } = useCore();
  const qc = useQueryClient();
  const [mode, setMode] = useState<Mode>(initialMode);
  const importing = mode !== "create";
  const sharing = purpose === "share" && mode === "github";
  const [name, setName] = useState(() => repoNameFromUrl(initialUrl));
  const [nameTouched, setNameTouched] = useState(false);
  const [url, setUrl] = useState(initialUrl);
  /** The folder on this computer to copy in, for the disk tab. */
  const [source, setSource] = useState("");
  const [directory, setDirectory] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<{ id: string; boards: string[] } | null>(null);
  const [sort, setSort] = useState<ImportedBoardSort>("version");
  const abort = useRef<AbortController | null>(null);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(client.baseUrl).hostname);
  const canPick = local && !!host.pickDirectory;

  const destinationQuery = useQuery({
    queryKey: ["github-import-destination", client.baseUrl, name.trim(), directory],
    queryFn: () => client.importGitHubDestination(name.trim(), directory ?? undefined),
    enabled: mode === "github" && !!name.trim() && !result,
    retry: false,
    gcTime: 0,
  });
  // A previous name/location or a failed refresh must never authorize this import.
  const destination = !destinationQuery.isFetching && !destinationQuery.isError ? destinationQuery.data : undefined;

  const close = () => { if (!pending && !picking) onClose(); };
  const pick = async () => {
    if (!canPick || !host.pickDirectory) return;
    setPicking(true); setError(null);
    try { const path = await host.pickDirectory(); if (path) setDirectory(path); }
    catch (e) { setError(e); }
    finally { setPicking(false); }
  };
  const pickSource = async () => {
    if (!canPick || !host.pickDirectory) return;
    setPicking(true); setError(null);
    try {
      const path = await host.pickDirectory();
      if (path) { setSource(path); if (!nameTouched) setName(folderName(path)); }
    }
    catch (e) { setError(e); }
    finally { setPicking(false); }
  };
  const finish = async (id: string, boardAvailable = true) => {
    await qc.invalidateQueries({ queryKey: ["projects"] });
    if (sharing && boardAvailable) useUiStore.getState().requestShare(id);
    onCreated(id);
    if (mode === "create") useUiStore.getState().focusComposer();
    else if (!boardAvailable) {
      useUiStore.getState().setBoardTab("files");
      useUiStore.getState().setAssistantOpen(false);
    }
  };
  const submit = async () => {
    if (!name.trim() || pending || picking) return;
    setPending(true); setError(null);
    try {
      if (mode === "create") {
        const project = await client.createProject(name.trim(), directory ?? undefined);
        await finish(project.id);
      } else {
        const from = mode === "github" ? url.trim() : source.trim();
        if (!from || (mode === "github" && (!destination || destination.exists))) return;
        abort.current = new AbortController();
        const imported = mode === "github"
          ? await client.importGitHub(from, name.trim(), directory ?? undefined, abort.current.signal, githubBoard)
          : await client.importFolder(from, name.trim(), abort.current.signal);
        await qc.invalidateQueries({ queryKey: ["projects"] });
        if (githubBoard) onCreated(imported.project.id);
        else if (imported.boards.length !== 1 || !imported.adoptedBoard) setResult({ id: imported.project.id, boards: imported.boards });
        else await finish(imported.project.id);
      }
    } catch (e) {
      setError(abort.current?.signal.aborted ? "Import canceled. No project was added." : e);
    } finally { abort.current = null; setPending(false); }
  };
  const adopt = async (path: string) => {
    if (!result || pending) return;
    setPending(true); setError(null);
    try { await client.adoptImportedBoard(result.id, path); await finish(result.id); }
    catch (e) { setError(e); }
    finally { setPending(false); }
  };
  return <Dialog open onClose={close} closeDisabled={pending || picking} title={result ? sharing ? "Choose the board to share" : "Project imported" : sharing ? "Share from GitHub" : importing ? "Import project" : "Create project"} className="!w-[520px]">
    {!result && <div className="mb-5 flex gap-2" role="tablist" aria-label="Project setup">
      <Button type="button" role="tab" aria-selected={mode === "create"} {...(mode === "create" ? { variant: "primary" as const } : {})} disabled={pending || !!githubBoard} onClick={() => { setMode("create"); setError(null); }}>New project</Button>
      <Button type="button" role="tab" aria-selected={mode === "github"} {...(mode === "github" ? { variant: "primary" as const } : {})} disabled={pending} onClick={() => { setMode("github"); setError(null); }}>From GitHub</Button>
      {purpose !== "share" && local && <Button type="button" role="tab" aria-selected={mode === "disk"} {...(mode === "disk" ? { variant: "primary" as const } : {})} disabled={pending || !!githubBoard} onClick={() => { setMode("disk"); setError(null); }}>From this computer</Button>}
    </div>}
    {result ? <div className="space-y-4">
      {result.boards.length === 0 ? <p className="text-sm leading-6 text-muted">Project imported. No KiCad board was found. You can add one later.</p> : <>
        <p className="text-sm text-muted">Choose the board to open. Other versions stay in Files.</p>
        <label className="flex items-center justify-between gap-2 text-sm">Sort boards<Select aria-label="Sort imported boards" value={sort} disabled={pending} onChange={event => setSort(event.target.value as ImportedBoardSort)} className="rounded-md border border-border bg-panel px-2 py-2"><option value="version">Version · newest first</option><option value="path">Path · A–Z</option></Select></label>
        <div className="max-h-[45vh] space-y-2 overflow-y-auto" role="group" aria-label="KiCad boards">
          {[false, true].map(backup => {
            const paths = sortImportedBoards(result.boards.filter(path => isBackupBoard(path) === backup), sort);
            const choices = paths.map(path => <Button key={path} type="button" disabled={pending} className="!h-auto min-h-12 w-full !whitespace-normal !items-start !flex-col !gap-1 !py-3 text-left" title={path} onClick={() => void adopt(path)}><strong>{importedBoardLabel(path)}</strong><span className="min-w-0 w-full break-all text-xs font-normal leading-5 text-muted">{path}</span></Button>);
            return backup ? paths.length > 0 && <details key="backups"><summary className="cursor-pointer py-3 text-sm text-fg">Backups & archives · {paths.length}</summary><div className="space-y-2">{choices}</div></details> : <div key="boards" className="space-y-2">{choices}</div>;
          })}
        </div>
      </>}
      {pending && <p role="status" className="text-sm text-muted">Opening board…</p>}
      {error != null && <ErrorNotice error={error} />}
      <div className="flex justify-end"><Button type="button" disabled={pending} onClick={() => void finish(result.id, false)}>{result.boards.length ? "Open without board" : "Open project"}</Button></div>
    </div> : <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      {mode === "github" && <label className="flex flex-col gap-2 text-[13px] font-medium">GitHub URL
        <Input autoFocus type="url" required value={url} readOnly={!!githubBoard} disabled={pending} onChange={(e) => {
          const next = e.target.value; setUrl(next);
          if (!nameTouched) {
            try { setName(parsePublicGitHubUrl(next).repo); }
            catch { setName(""); }
          }
        }} placeholder="https://github.com/owner/repo" className="h-11" />
        <span className="text-xs font-normal leading-5 text-muted">{sharing ? "fabPlane copies the repository to this computer to draw its boards, then you choose who can see them. " : ""}Private repositories need GitHub connected on Home. The Git origin stays connected.</span>
      </label>}
      {githubBoard && <p className="break-all text-xs text-muted">Workspace selected {githubBoard.path} at {githubBoard.commit.slice(0, 8)}.</p>}
      {mode === "disk" && <div className="flex flex-col gap-2"><span className="text-[13px] font-medium">Folder to import</span>
        {canPick ? <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-bg/40 p-4">
          <div className="flex min-w-0 flex-1 items-start gap-3"><Icon name="folderOpen" className="mt-0.5 shrink-0 text-muted" />
            <div className="min-w-0 break-all text-[13px] font-medium">{source || "No folder chosen"}</div></div>
          <Button type="button" autoFocus={!source} disabled={pending || picking} onClick={() => void pickSource()}>{picking ? "Choosing…" : source ? "Change folder" : "Choose folder…"}</Button>
        </div> : <Input autoFocus required value={source} disabled={pending} aria-label="Folder to import" onChange={(e) => { const next = e.target.value; setSource(next); if (!nameTouched) setName(folderName(next)); }} placeholder="/path/to/project" className="h-11" />}
        <span className="text-xs leading-5 text-muted">fabPlane opens this folder where it is; nothing is copied or moved. It adds a fabdesk.json file and a few working folders, and a board you open is copied to board.kicad_pcb at the top level.</span>
      </div>}
      <label className="flex flex-col gap-2 text-[13px] font-medium">Project name
        <div className="relative"><Icon name="folder" className="pointer-events-none absolute left-3 top-3 text-muted" />
          <Input autoFocus={mode === "create"} required maxLength={80} value={name} disabled={pending} onChange={(e) => { setNameTouched(true); setName(e.target.value); }} placeholder="My project" className="h-11 pl-10" data-testid="create-project-name" />
        </div>
      </label>
      {mode !== "disk" && <div className="flex flex-col gap-2"><span className="text-[13px] font-medium">Project location</span>
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-bg/40 p-4">
          <div className="flex min-w-0 flex-1 items-start gap-3"><Icon name="folder" className="mt-0.5 shrink-0 text-muted" />
            <div className="min-w-0 text-[13px]"><div className="break-all font-medium">{directory ?? "Default projects folder"}</div>
              {mode === "create" && <p className="mt-1 text-xs leading-5 text-muted">A new folder will be created here for your project.</p>}</div></div>
          {canPick ? <div className="flex flex-wrap gap-2"><Button type="button" disabled={pending || picking} onClick={() => void pick()}>{picking ? "Choosing…" : directory ? "Change folder" : "Choose folder…"}</Button>
            {directory && <Button type="button" disabled={pending || picking} onClick={() => setDirectory(null)}>Use default</Button>}</div> : <p className="text-xs leading-5 text-muted">{local ? "Folder selection is available in the desktop app." : "The project will be created on the connected computer."}</p>}
        </div>
      </div>}
      {mode === "github" && name.trim() && <div className="rounded-xl bg-panel-2/70 px-3 py-2 text-xs leading-5" aria-live="polite">
        {destinationQuery.isError ? <>
          <p className="font-medium text-danger">Couldn’t check the project location.</p>
          <p>Your import details are kept. Retry, or choose another name or location.</p>
          <ErrorNotice error={destinationQuery.error} />
          <Button type="button" size="sm" disabled={pending || picking} onClick={() => void destinationQuery.refetch()}>Retry location check</Button>
        </> : <>Destination: <span className="break-all font-medium">{destination?.path ?? "Checking…"}</span>{destination?.exists && <span className="block text-danger">This folder already exists. Choose another name or location.</span>}</>}
      </div>}
      {pending && importing && <p role="status" className="text-xs text-muted">{mode === "github" ? "Cloning repository" : "Opening folder"} and checking for KiCad boards…</p>}
      {error != null && <ErrorNotice error={error} />}
      <div className="sticky bottom-0 z-10 flex flex-wrap justify-end gap-3 border-t border-border bg-panel py-3">
        <Button type="button" disabled={picking} onClick={() => { if (pending && abort.current) abort.current.abort(); else close(); }}>{pending && importing ? "Cancel import" : "Cancel"}</Button>
        <Button type="submit" variant="primary" disabled={!name.trim() || pending || picking || (mode === "github" && (!url.trim() || !destination || destination.exists)) || (mode === "disk" && !source.trim())}>{pending ? importing ? sharing ? "Copying…" : "Importing…" : "Creating…" : sharing ? "Continue to sharing" : importing ? "Import project" : "Create project"}</Button>
      </div>
    </form>}
  </Dialog>;
}
