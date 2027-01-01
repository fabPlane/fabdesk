/**
 * The page the Blood prototype shows in its web view: one fabdesk view at a time, with no app frame.
 * The native window owns navigation. It calls `window.fabEmbed.show(...)`; this page answers over
 * the `fab` message handler, so a button in here that opens another view moves the native tabs too.
 */
import "./index.css";
import { CoreClient, CoreProvider, SketchPad, SettingsDialog, useTheme, browserHost, useUiStore, type BoardTab, type HostAdapter } from "@fabdesk/ui";
import { Component, StrictMode, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { WORKSPACE_AREAS, type WorkspaceArea } from "@fabdesk/client-core";
import { Icon } from "../../../packages/ui/src/components/Icon";
import { WorkspaceMenu } from "../../../packages/ui/src/layout/WorkspaceMenu";
import { OpenSourceView } from "../../../packages/ui/src/opensource/OpenSourceView";
import { BoardPanel } from "../../../packages/ui/src/board/BoardPanel";
import { ConnectionsWorkspace } from "../../../packages/ui/src/board/ConnectionsWorkspace";
import { HistoryWorkspace } from "../../../packages/ui/src/board/HistoryWorkspace";
import { InventoryView } from "../../../packages/ui/src/inventory/InventoryView";
import { OrderFlow } from "../../../packages/ui/src/order/OrderFlow";
import { ProjectOverview } from "../../../packages/ui/src/layout/ProjectOverview";
import { ProjectStatus } from "../../../packages/ui/src/layout/ProjectStatus";
import { CreateProjectDialog } from "../../../packages/ui/src/sidebar/CreateProjectDialog";
import { WorkHub } from "../../../packages/ui/src/work/WorkHub";
import "../../../packages/ui/src/layout/canvas-styles.css";

interface Boot { core: string; token: string }
interface Target { projectId: string | null; area: string; tab: string; file?: string | null; /** Show the "Ask fabPlane" button, because the native chat is closed. */ ask?: boolean; /** Rows of the native header's menu, while it is open. */ menu?: string[] | null }
type Reply = { type: "ready" } | { type: "shown"; area: string; tab: string } | { type: "nav"; area: string; tab: string } | { type: "closed" } | { type: "created"; id: string } | { type: "ask" } | { type: "menu"; row: number } | { type: "error"; message: string };

declare global {
  interface Window {
    __fabBoot?: Boot;
    fabEmbed?: { show: (target: Target) => void };
    webkit?: { messageHandlers?: { fab?: { postMessage: (message: string) => void } } };
  }
}

const post = (reply: Reply) => window.webkit?.messageHandlers?.fab?.postMessage(JSON.stringify(reply));

/** In a plain browser there is no native window to boot the page, so the address does it. */
function browserBoot(): Boot {
  const q = new URLSearchParams(location.search);
  return { core: q.get("core") ?? "", token: q.get("token") ?? "" };
}
const boot = window.__fabBoot ?? browserBoot();
const client = new CoreClient({ baseUrl: boot.core, token: boot.token });
const host: HostAdapter = { ...browserHost, platform: "web" };

class Guard extends Component<{ children: ReactNode }, { message: string | null }> {
  override state = { message: null as string | null };
  static getDerivedStateFromError(error: unknown) { return { message: error instanceof Error ? error.message : String(error) }; }
  override componentDidCatch(error: unknown) { post({ type: "error", message: error instanceof Error ? error.message : String(error) }); }
  override render() { return this.state.message ? <p className="p-6 text-sm text-danger" role="alert">This view failed: {this.state.message}</p> : this.props.children; }
}

function apply({ projectId, area, tab, file }: Target) {
  const ui = useUiStore.getState();
  if (ui.activeProjectId !== projectId) ui.setActiveProject(projectId);
  if (!projectId) useUiStore.getState().setActiveOpenSourceId(area === "design" ? tab : null);
  if (tab && ["boards", "mechanical", "parts", "outputs", "review", "files"].includes(area)) {
    useUiStore.getState().setWorkspaceArea(area as WorkspaceArea);
    // Shopping is a switch inside the parts view, not a tab of its own.
    useUiStore.getState().setWorkspaceTab((tab === "shopping" ? "bom" : tab) as BoardTab);
  }
  if (file) useUiStore.getState().openProjectFile(file);
  useUiStore.getState().setSketchOpen(area === "sketch", "draw");
  useUiStore.getState().setSettingsOpen(area === "settings");
}

/** The app's own area menu. On native screens the window draws the same one. */
function Destinations({ area }: { area: string }) {
  return <nav className="fd-canvas-destinations" aria-label="Project workspace">
    <WorkspaceMenu label={<><Icon name="library" width={16} height={16} /><span>{WORKSPACE_AREAS[area as WorkspaceArea]?.label ?? "Sketch"}</span><Icon name="chevronDown" width={14} height={14} /></>}>
      <div className="fd-menu-caption">Project workspace</div>
      {(Object.keys(WORKSPACE_AREAS) as WorkspaceArea[]).map((key) => <button key={key} aria-current={area === key ? "page" : undefined} onClick={() => post({ type: "nav", area: key, tab: "" })}>{WORKSPACE_AREAS[key].label}</button>)}
    </WorkspaceMenu>
  </nav>;
}

/** The header's menu belongs to the window, but only the page can draw over the page. */
function HeaderMenu({ rows }: { rows: string[] }) {
  return <div className="fixed inset-0 z-50" onClick={() => post({ type: "menu", row: -1 })}>
    <div className="fd-workspace-menu fd-embed-menu"><div className="fd-workspace-menu-content">{rows.map((row, i) => <button key={row} onClick={(event) => { event.stopPropagation(); post({ type: "menu", row: i }); }}>{row}</button>)}</div></div>
  </div>;
}

/** Opens the shopping side of the parts view, and reports the way back to the native parts list. */
function Shopping() {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useEffect(() => { root?.querySelector<HTMLButtonElement>('[data-testid="bom-view-shopping"]')?.click(); }, [root]);
  return <div ref={setRoot} className="h-full" onClickCapture={(event) => {
    if (!(event.target as HTMLElement).closest('[data-testid="bom-view-project"]')) return;
    event.stopPropagation();
    post({ type: "nav", area: "parts", tab: "bom" });
  }}><BoardPanel canvas /></div>;
}

function Surface({ target }: { target: Target }) {
  const { projectId, area, tab } = target;
  if (area === "work") return <main className="fd-home-surface" data-home-view="work"><WorkHub compact={false} onShowAll={() => {}} onImportRepo={() => {}} /></main>;
  if (area === "create" || area === "import") return <CreateProjectDialog key={area} initialMode={area === "import" ? "github" : "create"} onClose={() => post({ type: "closed" })} onCreated={(id) => post({ type: "created", id })} />;
  if (area === "inventory") return <InventoryView />;
  if (area === "design") return <OpenSourceView />;
  if (!projectId || area === "sketch" || area === "settings") return null;
  if (area === "connections") return <ConnectionsWorkspace key={projectId} projectId={projectId} />;
  if (area === "history") return <HistoryWorkspace key={projectId} projectId={projectId} />;
  if (area === "overview") return <ProjectOverview key={projectId} boardPicker={false} />;
  if (area === "status") return <ProjectStatus key={projectId} />;
  if (area === "order") return <OrderFlow />;
  if (tab === "shopping") return <Shopping key={projectId} />;
  return <BoardPanel key={`${projectId}:${area}:${tab}`} canvas navigation={area === "boards" ? <Destinations area={area} /> : null} />;
}

function Embed() {
  useTheme();
  const [target, setTarget] = useState<Target>({ projectId: null, area: "", tab: "" });
  useEffect(() => {
    let current: Target = { projectId: null, area: "", tab: "" };
    // Opening an area first lands on its remembered tab. That step is not a move the native side should follow.
    let applying = false;
    window.fabEmbed = {
      show: (next) => {
        current = next;
        applying = true;
        try { apply(next); } finally { applying = false; }
        setTarget(next);
        // A covered window gets no animation frames, so a timer answers there.
        let told = false;
        const tell = () => { if (!told) { told = true; post({ type: "shown", area: next.area, tab: next.tab }); } };
        requestAnimationFrame(tell);
        setTimeout(tell, 300);
      },
    };
    const stop = useUiStore.subscribe((state, before) => {
      // These two are dialogs with their own close button, so closing one leaves nothing to show.
      if (current.area === "sketch" && before.sketchOpen && !state.sketchOpen) post({ type: "closed" });
      if (current.area === "settings" && before.settingsOpen && !state.settingsOpen) post({ type: "closed" });
      if (applying) return;
      if (state.workspaceArea === before.workspaceArea && state.boardTab === before.boardTab) return;
      if (state.workspaceArea === current.area && state.boardTab === current.tab) return;
      current = { ...current, area: state.workspaceArea, tab: state.boardTab };
      post({ type: "nav", area: state.workspaceArea, tab: state.boardTab });
    });
    post({ type: "ready" });
    // A plain browser has no native side to say what to show.
    const q = new URLSearchParams(location.search);
    if (q.get("project") || q.get("area")) window.fabEmbed.show({ projectId: q.get("project"), area: q.get("area") ?? "boards", tab: q.get("tab") ?? "" });
    return () => { stop(); delete window.fabEmbed; };
  }, []);
  const { area, file } = target;
  const destinations = !!target.projectId && area in WORKSPACE_AREAS && !file;
  return <div data-embed-area={area} data-embed-file={!!file || undefined} className="fd-embed fd-canvas-workspace flex min-w-0 flex-col">
    <main className="fd-canvas-main" data-area={area} data-task-toolbar={destinations}>
      {destinations && area !== "boards" && <Destinations area={area} />}
      <div className="fd-canvas-surface"><Guard key={`${target.projectId}:${target.area}:${target.tab}`}><Surface target={target} /></Guard></div>
    </main>
    {target.ask && <button className="fd-ask-fabdesk" aria-label="Ask fabPlane" onClick={() => post({ type: "ask" })}><Icon name="sparkles" width={19} height={19} /><span>Ask fabPlane</span><Icon name="mic" width={19} height={19} /></button>}
    {target.menu && <HeaderMenu rows={target.menu} />}
    <SketchPad />
    <SettingsDialog />
  </div>;
}

// The native window has only a dark theme.
useUiStore.getState().setThemeId("fabplane-dark");
createRoot(document.getElementById("root")!).render(
  <StrictMode><CoreProvider client={client} host={host}><Embed /></CoreProvider></StrictMode>,
);
