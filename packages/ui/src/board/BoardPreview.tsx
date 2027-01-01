import { studioMap } from "./studio-map";
import { useAutomaticBoardViews,useBoardSources,useProject } from "@fabdesk/client-core";
import type { BoardLayers,BoardSourceSelection } from "@fabdesk/protocol";
import { lazy,Suspense,useEffect,useMemo,useRef,useState } from "react";
import { Button,EmptyState,LoadError,Spinner } from "../components/ui";
import { PreviewError, PreviewRecovery } from "./AutomaticPreviewStatus";
import { SvgViewer } from "./SvgViewer";
import "./board-preview.css";
import {ComponentStudio} from "./ComponentStudio";
import {useComponentStudio} from "./useComponentStudio";
import { ModelTransfers } from "./ModelTransfers";
import { PartSources } from "./PartSources";
import { summarizeModelWarnings } from "./model-warnings";
import { StackupPanel } from "./StackupPanel";

const ModelCanvas = lazy(() => import("./ModelCanvas"));
const names: Record<string, string> = { "F.Cu": "Top copper", "B.Cu": "Bottom copper", "F.SilkS": "Top silkscreen", "B.SilkS": "Bottom silkscreen", "F.Mask": "Top solder mask", "B.Mask": "Bottom solder mask", "F.Paste": "Top solder paste", "B.Paste": "Bottom solder paste", "Edge.Cuts": "Board outline" };
export function boardLayerColor(svg: string) {
  const counts = new Map<string, number>();
  for (const match of svg.matchAll(/(?:stroke|fill):\s*(#[a-fA-F0-9]{6})/g)) {
    const color = match[1]!.toLowerCase();
    if (color !== "#000000" && color !== "#ffffff") counts.set(color, (counts.get(color) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "#9baea5";
}

/** Exported layers share native page coordinates. Display SVGs as images, never active markup. */
export function combineBoardLayers(layers: BoardLayers["layers"], hidden: ReadonlySet<string>): string {
  const first = layers[0]?.svg.match(/<svg\b[^>]*>/)?.[0];
  if (!first) return "";
  return first + layers.filter(layer => !hidden.has(layer.name)).map(layer => {
    const start = layer.svg.indexOf(">", layer.svg.indexOf("<svg")) + 1;
    return `<g>${layer.svg.slice(start, layer.svg.lastIndexOf("</svg>"))}</g>`;
  }).join("") + "</svg>";
}

export function BoardPreview({ projectId, mode, directory = ".", board, sourceStamp, enabled = true }: {
  projectId: string; mode: "pcb" | "3d" | "layers"; directory?: string;
  board?: BoardSourceSelection; sourceStamp: string; enabled?: boolean;
}) {
  const previews = useAutomaticBoardViews({ mode, projectId, directory, sourceStamp, enabled, ...(board ? { board } : {}) });
  const [side, setSide] = useState<"top" | "bottom">("top");
  const [showComponents, setShowComponents] = useState(true);
  const [fitRequest, requestFit] = useState(0);
  const [viewRevision, setViewRevision] = useState(0);
  const [selectionToolbar, setSelectionToolbar] = useState<HTMLDivElement | null>(null);
  useEffect(() => { if (enabled && mode !== "layers") void studioMap(); }, [enabled,mode]);
  const modelView = useRef<"2d" | "3d" | null>(null);
  if (mode !== "layers") modelView.current = mode === "pcb" ? "2d" : "3d";
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [layerMode, setLayerMode] = useState<"artwork" | "stackup">("artwork");
  // Mount the layer viewer on first use, then preserve its pan and zoom across tabs.
  const hasViewedLayers = useRef(false);
  if (mode === "layers") hasViewedLayers.current = true;
  const layers = hasViewedLayers.current ? previews.layers.data : undefined;
  const drawing = useMemo(() => combineBoardLayers(layers?.layers ?? [], hidden), [layers, hidden]);
  const layerColors = useMemo(() => new Map(layers?.layers.map(layer => [layer.name, boardLayerColor(layer.svg)]) ?? []), [layers]);
  const layerView = mode === "layers", current = layerView ? previews.layers : previews.model;
  const error = current.error;
  const quickDrawing = mode === "pcb" && !previews.model.data ? previews.pcb.data : null;
  const hasDrawing = !!current.data || !!quickDrawing;
  const pendingModels = !layerView && !previews.model.isPlaceholderData && !!previews.model.data?.pendingModels;
  const transfers = pendingModels && previews.model.isFetching && showComponents ? previews.model.data?.transfers : undefined;
  const notes = useMemo(() => summarizeModelWarnings(previews.model.data?.warnings ?? []), [previews.model.data?.warnings]);
  const studio=useComponentStudio({projectId,...(board?{board}:{}),enabled},directory,previews.model.data?.blob,notes.manual,!previews.model.isPlaceholderData&&!previews.model.updating&&!error);
  const expanded=studio.open&&!layerView;
  const collisions = studio.fit?.pairs.filter(pair => pair.crossing).length ?? 0;
  const missingSeat = notes.messages.some(line => line.startsWith("Speaker placement missing"));
  const fitAlert = collisions ? collisions + (collisions === 1 ? " collision" : " collisions") + (missingSeat ? "\u00a0\u00b7 Speaker unplaced" : "")
    : missingSeat ? "Speaker unplaced" : studio.fit?.limited ? "Scan incomplete" : studio.fit?.pairs.length ? "Check clearance" : "";
  let status = "";
  if (quickDrawing && error) status = "Showing PCB drawing · 3D unavailable";
  else if (error) status = "Preview needs attention";
  else if (previews.pcb.error) status = previews.pcb.error.message;
  else if (pendingModels && previews.model.isFetching) status = "Loading component models…";
  else if (!layerView && (previews.model.isPlaceholderData || previews.model.updating)) status = "Updating preview…";
  else if (!layerView && showComponents && fitAlert) status = fitAlert;
  else if (!layerView && showComponents && previews.model.data?.warnings.length) status = notes.status;
  else if (pendingModels) status = "Showing available components";
  else if (!enabled) status = "Checking board source…";
  else if (previews.model.updating || previews.layers.updating || previews.pcb.updating) status = "Updating from saved board…";
  return <div className="fd-board-preview" data-testid="automatic-board-preview" data-mode={mode}>
    <div className="fd-preview-topbar">
      <div className="fd-preview-side" aria-label="Board side" hidden={layerView}>
        {(["top", "bottom"] as const).map(value => <Button key={value} size="sm" disabled={!previews.model.data} variant={side === value ? "primary" : "ghost"} aria-pressed={side === value} onClick={() => { setSide(value); setViewRevision(revision => revision + 1); }}>{value === "top" ? "Top" : "Bottom"}</Button>)}
      </div>
      <div className="fd-preview-side" role="group" aria-label="Board assembly" hidden={layerView}>
        <Button size="sm" disabled={!previews.model.data} variant={showComponents ? "primary" : "ghost"} aria-pressed={showComponents} onClick={() => setShowComponents(true)}>Assembled</Button>
        <Button size="sm" disabled={!previews.model.data} variant={!showComponents ? "primary" : "ghost"} aria-pressed={!showComponents} onClick={() => setShowComponents(false)}>Bare board</Button>
      </div>
      <div className="fd-preview-selection" ref={setSelectionToolbar} hidden={layerView || !showComponents} />
      {layerView && <div className="fd-preview-side" role="group" aria-label="Layer view">
        <Button size="sm" variant={layerMode === "artwork" ? "primary" : "ghost"} aria-pressed={layerMode === "artwork"} onClick={() => setLayerMode("artwork")}>Artwork</Button>
        <Button size="sm" variant={layerMode === "stackup" ? "primary" : "ghost"} aria-pressed={layerMode === "stackup"} onClick={() => setLayerMode("stackup")}>Stackup</Button>
      </div>}
      {fitAlert && status === fitAlert ? <button className="fd-fit-alert" onClick={() => { requestFit(n => n + 1); studio.setOpen(true); }} title="See mechanical fit in Readiness">{fitAlert}</button> : <span className="fd-board-preview-status" role="status" title={error?.message}>{status}</span>}
      {mode==="3d"&&<Button size="sm" variant="ghost" aria-pressed={studio.studio} onClick={()=>studio.setStudio(!studio.studio)}>{studio.studio?"Studio light":"Standard light"}</Button>}
      {!layerView&&<Button size="sm" aria-expanded={expanded} variant={expanded?"primary":"ghost"} onClick={()=>studio.setOpen(!studio.open)}>Readiness{!expanded && studio.pending?.size ? " ("+studio.pending.size+" unsaved)" : ""}</Button>}
      {error && hasDrawing && <PreviewRecovery error={error} retry={() => void current.retry()} />}
    </div>
    <div className="fd-studio-layout"><div className="fd-preview-stage">
      {quickDrawing && <div className="fd-preview-surface"><SvgViewer svg={quickDrawing} viewKey={`${projectId}:${directory}:quick-pcb`} fitLabel="Fit board" /></div>}
      <div className="fd-preview-surface" style={{ visibility: layerView || quickDrawing ? "hidden" : "visible" }} inert={!!quickDrawing || layerView || undefined} aria-hidden={!!quickDrawing || layerView}>
        {modelView.current && previews.model.data && <Suspense fallback={<Spinner />}><ModelCanvas previewSettings={studio.settings} projectId={projectId} path={previews.path} blob={previews.model.data.blob} viewMode={modelView.current} side={side} viewRevision={viewRevision} showComponents={showComponents} selectionToolbar={selectionToolbar} selectionSource={{ projectId, ...(board ? { board } : {}), enabled }} /></Suspense>}
      </div>
      <div className="fd-preview-surface fd-preview-layers" style={{ visibility: layerView ? "visible" : "hidden" }} inert={!layerView || undefined} aria-hidden={!layerView}>
        {layerView && layerMode === "stackup" ? <StackupPanel projectId={projectId} /> : layers && <><aside aria-label="PCB layers"><header><strong>Layers</strong><Button size="sm" variant="ghost" onClick={() => setHidden(new Set())}>Show all</Button></header>{layers.layers.map(layer => <label key={layer.name}><input type="checkbox" checked={!hidden.has(layer.name)} onChange={event => setHidden(previous => { const next = new Set(previous); if (event.target.checked) next.delete(layer.name); else next.add(layer.name); return next; })} /><span className="fd-layer-swatch" style={{ background: layerColors.get(layer.name) }} /><span>{names[layer.name] ?? layer.name.replace(/^In(\d+)\.Cu$/, "Inner $1 copper")}<small>{layer.name}</small></span></label>)}</aside><div className="fd-layer-drawing"><SvgViewer svg={drawing} viewKey={`${projectId}:${directory}:layers`} fitLabel="Fit board" />{layers.layers.every(layer => hidden.has(layer.name)) && <div className="fd-preview-notice">All layers hidden. Select a layer to show it.</div>}</div></>}
      </div>
      {transfers?.length ? <ModelTransfers rows={transfers}/> : !layerView && showComponents && !!previews.model.data?.warnings.length && <details className="fd-preview-model-notes" data-info={!notes.messages.length || undefined}><summary>{notes.sources.length ? "Model sources" : "Model export notes"}</summary>
        <PartSources sources={notes.sources} coverage={notes.coverage} />
        {notes.messages.some(m => m.includes("catalog paused after refusing requests")) &&
          <p role="status">Catalog temporarily unavailable. Showing cached models and estimates.</p>}
        {notes.messages.filter(m => m.startsWith("Speaker placement")).map(m => <p key={m}>{m}</p>)}
        {!!notes.estimates.length && <p>Approximate geometry for {notes.estimates.join(", ")}. Check the part drawings before relying on fit.</p>}
        {!!notes.absent.length && <p>Missing bodies for {notes.absent.join(", ")}. Add a manufacturer part number or LCSC code for automatic lookup, or attach a STEP file.</p>}
        {notes.messages.length > 0 && <details open={!notes.estimates.length && !notes.absent.length}><summary>Exporter messages</summary><ul>{[...new Set(notes.messages)].map(warning => <li key={warning}>{warning}</li>)}</ul></details>}</details>}
      {!hasDrawing && !error && <div className="fd-preview-loading" role="status"><Spinner /><strong>Preparing your board</strong><span>You can switch views while previews load.</span></div>}
      {error && !hasDrawing && <div className="fd-preview-loading"><PreviewError error={error} retry={() => void current.retry()} /></div>}
    </div>{expanded&&<ComponentStudio s={studio} notes={notes} fitRequest={fitRequest} onFitShown={() => requestFit(0)}/>}</div>
  </div>;
}

export function RootBoardPreview({ projectId, mode }: { projectId: string; mode: "pcb" | "3d" | "layers" }) {
  const project = useProject(projectId), sources = useBoardSources(projectId);
  const file = project.data?.files.find(file => file.path === "board.kicad_pcb");
  if (project.isError || sources.isError) return <LoadError title="Could not inspect board source" onRetry={() => { void project.refetch(); void sources.refetch(); }} />;
  if (project.isPending || sources.isPending) return <div className="fd-preview-loading"><Spinner /></div>;
  if (!file || sources.data?.mode !== "single") return <EmptyState title="Your board preview will appear here">Save a PCB to see its 2D, 3D and layer views automatically.</EmptyState>;
  return <BoardPreview projectId={projectId} mode={mode} sourceStamp={`${file.mtime}:${file.size}`} enabled={!sources.isFetching} />;
}
