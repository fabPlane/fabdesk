import { afterSave, type Drafts } from "./studio-parts";
import { useCallback, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCoreClient, runPreviewTool, useProject, previewInputStamp } from "@fabdesk/client-core";
import type {
  StudioReport,
  StudioComponent,
  ModelAdjustment,
  StudioChecks,
  StudioStock,
} from "@fabdesk/protocol";
import type { FitReport, PreviewSettings } from "./assembly-fit";
import { useBoardPartSelection, type PartSelectionSource } from "./usePartSelection";
export type Edit = Pick<StudioComponent, "ref" | "key" | "mpn" | "lcsc" | "adjustment">;
export const neutral: ModelAdjustment = { x: 0, y: 0, z: 0, turn: 0, flip: false };
export function asEdit(p: StudioComponent): Edit {
  return { ref: p.ref, key: p.key, mpn: p.mpn, lcsc: p.lcsc, adjustment: p.adjustment };
}
export function useComponentStudio(
  source: PartSelectionSource,
  directory: string,
  blob: Blob | undefined,
  manual: Map<string, string>,
  ready: boolean,
) {
  const { projectId, board } = source,
    client = useCoreClient(),
    cache = useQueryClient(),
    selection = useBoardPartSelection(source);
  const [open, setOpen] = useState(false),
    [studio, setStudio] = useState(true);
  const [drafts, setDrafts] = useState<Drafts | null>(null);
  const [task, setTask] = useState(""),
    [failure, setFailure] = useState("");
  const [checks, setChecks] = useState<{ stamp: string; data: StudioChecks }>();
  const [stock, setStock] = useState<{ revision: string; data: StudioStock }>();
  const [search, setSearch] = useState<{ ref: string; revision: string; data: StudioStock }>();
  const files = useProject(projectId).data?.files ?? [];
  const stamp = previewInputStamp(files);
  const saved = files.some(
    (f) => f.path === (directory === "." ? "" : directory + "/") + "board.components.json",
  );
  const key = ["component-studio", selection.scope, stamp];
  const call = async <T>(args: Record<string, unknown>) => {
    const response = (await runPreviewTool(client, "component_studio", {
      projectId,
      ...(board ? { board } : {}),
      ...args,
    })) as { json?: T };
    if (!response?.json) throw new Error("Component report unavailable. Refresh and try again.");
    return response.json;
  };
  const query = useQuery({
    queryKey: key,
    enabled: (open || saved || (ready && !!blob)) && source.enabled !== false,
    queryFn: () => call<StudioReport>({ action: "inspect" }),
    retry: false,
    staleTime: 30000,
  });
  const report = query.data,
    revision = report?.revision;
  const scope = selection.scope;
  const pending =
    drafts?.scope === scope && drafts.revision === revision ? drafts.edits : undefined;
  const active = open && selection.ref ? (pending?.get(selection.ref) ?? null) : null;
  function edit(next: Edit | null) {
    const ref = next?.ref ?? selection.ref;
    if (!ref || !revision || task === "Saving") return;
    setDrafts((prev) => {
      const edits = new Map(prev?.scope === scope && prev.revision === revision ? prev.edits : []);
      if (next) edits.set(ref, next);
      else edits.delete(ref);
      return edits.size ? { scope, revision, edits } : null;
    });
  }
  const [measured, setMeasured] = useState<{
    model: Blob;
    result: FitReport;
    revision: string;
    edit: Edit | null | undefined;
  }>();
  const onFit = useCallback(
    (result: FitReport) => {
      if (blob && revision) setMeasured({ model: blob, result, revision, edit: active });
    },
    [blob, revision, active],
  );
  const settings = useMemo<PreviewSettings>(() => {
    const adjustments = new Map<string, ModelAdjustment>(),
      refs: string[] = [];
    if (ready)
      for (const p of report?.parts ?? []) {
        refs.push(p.ref);
        const a = active?.ref === p.ref ? active.adjustment : p.adjustment;
        if (a && (!a.candidate || manual.get(p.ref) === a.candidate)) adjustments.set(p.ref, a);
      }
    return { studio, adjustments, refs, inspect: ready && !!report, onFit };
  }, [active, report, studio, ready, onFit, manual]);
  async function run(label: string, fn: () => Promise<void>) {
    if (task) return;
    setTask(label);
    setFailure("");
    try {
      await fn();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
    } finally {
      setTask("");
    }
  }
  const save = (edits: Edit[]) =>
    run("Saving", async () => {
      const data = await call<StudioReport>({ action: "save", revision, edits });
      cache.setQueryData(key, data);
      setDrafts((prev) => afterSave(prev, scope, revision, edits, data));
      setChecks(undefined);
      await cache.invalidateQueries({ queryKey: ["project", projectId] });
    });
  const check = () =>
    run("Checking KiCad", async () => {
      setChecks(undefined);
      const data = await call<StudioChecks>({ action: "checks", revision });
      setChecks({ stamp: selection.scope + stamp, data });
    });
  const lookup = (keywords: string[], ref?: string) =>
    run("Checking JLCPCB", async () => {
      if (!revision) return;
      const data: StudioStock = { at: new Date().toISOString(), items: [] };
      for (let i = 0; i < keywords.length; i += 80) {
        const chunk = await call<StudioStock>({
          action: "stock",
          revision,
          keywords: keywords.slice(i, i + 80),
        });
        data.items.push(...chunk.items);
      }
      if (ref) setSearch({ ref, revision, data });
      else setStock({ revision, data });
    });
  return {
    open,
    setOpen,
    studio,
    setStudio,
    selection,
    settings,
    query,
    save,
    check,
    lookup,
    task,
    failure,
    active,
    edit,
    pending,
    staleDrafts: !!revision && drafts?.scope === scope && drafts.revision !== revision,
    clearStale: () => setDrafts(null),
    fit:
      ready &&
      measured?.model === blob &&
      measured?.revision === revision &&
      measured?.edit === active
        ? measured?.result
        : undefined,
    checks: checks?.stamp === selection.scope + stamp ? checks.data : undefined,
    stock: stock?.revision === revision ? stock?.data : undefined,
    search:
      search?.revision === revision && search?.ref === selection.ref ? search?.data : undefined,
  };
}
export type StudioState = ReturnType<typeof useComponentStudio>;
