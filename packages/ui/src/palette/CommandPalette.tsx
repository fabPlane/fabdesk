import { commandValues } from "./localized-commands";
import { useLanguage } from "../i18n/LanguageProvider";
import { Command } from "cmdk";
import { useCallback, useDeferredValue, useState } from "react";
import { useAppActions } from "../app/useAppActions";
import { Dialog, Kbd } from "../components/ui";
import { useCore, useBoardSources, WORKSPACE_AREAS, workspaceAreaForView, workspaceViews, workspaceViewSearchTerms, type WorkspaceArea } from "@fabdesk/client-core";
import { useAuthStore, useChatSearch, useProjects, useThreads } from "@fabdesk/client-core";
import { openChatSearchResult } from "../chat/SearchResults";
import { BOARD_TABS, BOARD_TAB_LABELS, useUiStore } from "../stores/ui";
import { modKey } from "../util";
import { stencilThicknessMm } from "../stores/stencil-thickness";
import { useOpenWhatsNew } from "../whatsnew/WhatsNew";

export function CommandPalette() {
  const { t } = useLanguage();
  const commands = commandValues(t);
  const thicknessMm = useUiStore((s) => stencilThicknessMm(s.activeProjectId ? s.stencilThicknessByProject?.[s.activeProjectId] : undefined));
  const { host, client } = useCore();
  const open = useUiStore((s) => s.paletteOpen);
  const setOpen = useUiStore((s) => s.setPaletteOpen);
  const setActiveThread = useUiStore((s) => s.setActiveThread);
  const setActiveProject = useUiStore((s) => s.setActiveProject);
  const setBoardTab = useUiStore((s) => s.setBoardTab);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const toggleBoard = useUiStore((s) => s.toggleBoard);
  const canvasMode = useUiStore((s) => s.canvasMode);
  const projectId = useUiStore((s) => s.activeProjectId);
  const threadId = useUiStore((s) => s.activeThreadId);
  const sources = useBoardSources(projectId);
  const assembly = sources.data?.mode === "assembly";
  const setInventoryOpen = useUiStore((s) => s.setInventoryOpen);
  const dashboardUrl = useAuthStore((s) => s.state?.dashboardUrl);
  const actions = useAppActions();
  const openWhatsNew = useOpenWhatsNew();
  const threads = useThreads();
  const projects = useProjects();
  const [query, setQuery] = useState("");
  const search = useChatSearch(useDeferredValue(query));
  const searchGroups = new Map<string, { title: string; hits: Array<{ id: string; snippet: string; thread: NonNullable<typeof search.data>["pages"][number]["titles"][number] }> }>();
  for (const hit of search.data?.pages.flatMap((page) => page.messages) ?? []) {
    if (projectId && hit.thread.projectId !== projectId) continue;
    const group = searchGroups.get(hit.thread.id) ?? { title: hit.thread.title || t("palette.untitled"), hits: [] };
    group.hits.push({ id: hit.message.id, snippet: hit.snippet, thread: hit.thread });
    searchGroups.set(hit.thread.id, group);
  }
  const close = useCallback(() => { setOpen(false); setQuery(""); }, [setOpen]);
  const mod = modKey(host.platform);
  const pick = (fn: () => void) => () => {
    close();
    fn();
  };
  return (
    <Dialog open={open} onClose={close} bare ariaLabel="Command palette" className="w-[560px] max-w-full">
      <Command label={t("palette.title")} className="flex max-h-[70vh] flex-col" {...(canvasMode ? { filter: (value: string, search: string) => search.trim().toLowerCase().split(/\s+/).every(term => value.toLowerCase().includes(term)) ? 1 : 0 } : {})}>
        <Command.Input
          // Dialog records the opener before focusing this input. React autoFocus
          // runs earlier and would make the removed input the restore target.
          value={query}
          onValueChange={setQuery}
          placeholder={canvasMode ? t("palette.find") : t("palette.type")}
          className="h-12 shrink-0 w-full border-b border-border bg-transparent px-4 text-sm outline-none placeholder:text-muted"
        />
        <Command.List className="min-h-0 flex-1 overflow-auto p-1.5">
          <Command.Empty>{t("palette.empty")}</Command.Empty>
          {projectId && <Command.Group heading={t("home.project")}><Command.Item value={commands.home} onSelect={pick(() => useUiStore.getState().goHome(client.baseUrl))}>{t("nav.home")}</Command.Item></Command.Group>}
          {canvasMode && projectId && (Object.keys(WORKSPACE_AREAS) as WorkspaceArea[]).map(area => {
            const heading = area === "boards" && assembly ? t("palette.boards") : t(`palette.area.${area}`);
            const label = area === "overview" ? t("palette.overview") : heading;
            const aliases = area === "connections" ? "linked parts across boards cable relationships"
              : area === "history" ? "board revisions timeline compare parts changes"
              : area === "overview" ? "project all boards assembly" : "";
            return <Command.Group key={area} heading={heading}>
              {workspaceViews(area).length === 0 && (
                <Command.Item value={`${WORKSPACE_AREAS[area].label} ${aliases} ${label}`}
                  onSelect={pick(() => useUiStore.getState().setWorkspaceArea(area))}>
                  {label}
                </Command.Item>
              )}
              {workspaceViews(area).filter(view => !(assembly && area === "boards" && (view.tab === "cinema" || view.tab === "art"))).map(view => {
                const index = BOARD_TABS.indexOf(view.tab);

                return <Command.Item key={view.tab} disabled={!projectId} value={`${workspaceViewSearchTerms(area, view)} ${heading}`} onSelect={pick(() => { const ui = useUiStore.getState(); ui.setWorkspaceArea(area); ui.setWorkspaceTab(view.tab); })}>
                  {view.label}{index >= 0 && index < 9 && workspaceAreaForView(view.tab) === area ? <span className="ml-auto"><Kbd>{mod} + {index + 1}</Kbd></span> : null}
                </Command.Item>;
              })}
            </Command.Group>;
          })}
          <Command.Group heading={t("palette.actions")}>
            <Command.Item value={commands.chat} onSelect={pick(actions.newChat)}>
              {canvasMode ? t("chat.newConversation") : t("chat.new")} <span className="ml-auto"><Kbd>{mod} + Shift + O</Kbd></span>
            </Command.Item>
            {!canvasMode && <><Command.Item value={commands.finish} onSelect={pick(() => void actions.finishIt())}>
              {t("palette.finish")}
            </Command.Item>
            <Command.Item value={commands.route} onSelect={pick(() => void actions.routeBoard())}>
              {t("palette.route")}
            </Command.Item>
            <Command.Item value={commands.drc} onSelect={pick(() => void actions.runDrc())}>
              {t("palette.drc")}
            </Command.Item>
            <Command.Item value={commands.render} onSelect={pick(() => void actions.renderBoard())}>
              {t("palette.render")}
            </Command.Item>
            <Command.Item value={commands.stencil} onSelect={pick(() => void actions.exportStencil())}>
              {t("palette.stencil")} · {thicknessMm.toFixed(2)} mm
            </Command.Item>
            <Command.Item
              value={commands.laser}
              onSelect={pick(() => void actions.exportLaserStencil())}
            >
              {t("palette.laser")}
            </Command.Item></>}
            {canvasMode && <Command.Item value={commands.ask} onSelect={pick(() => useUiStore.getState().focusComposer())}>{t("palette.ask")}</Command.Item>}
            {(!canvasMode || threadId) && <><Command.Item value={commands.pin} onSelect={pick(() => void actions.pinThread())}>
              {t("palette.pin")} <span className="ml-auto"><Kbd>{mod} + Shift + P</Kbd></span>
            </Command.Item>
            <Command.Item value={commands.branch} onSelect={pick(() => void actions.branchThread())}>
              {t("palette.branch")} <span className="ml-auto"><Kbd>{mod} + Shift + D</Kbd></span>
            </Command.Item></>}
            <Command.Item value={commands.sketch} onSelect={pick(actions.openSketch)}>
              {t("palette.sketch")} <span className="ml-auto"><Kbd>{mod} + Shift + S</Kbd></span>
            </Command.Item>
            <Command.Item value={commands.settings} onSelect={pick(actions.openSettings)}>
              {t("settings.title")} <span className="ml-auto"><Kbd>{mod} + ,</Kbd></span>
            </Command.Item>
            {openWhatsNew && (
              <Command.Item value={commands.news} onSelect={pick(openWhatsNew)}>
                {t("palette.news")}
              </Command.Item>
            )}
            <Command.Item value={commands.inventory} onSelect={pick(() => setInventoryOpen(true))}>
              {t("nav.inventory")}
            </Command.Item>
            {dashboardUrl && (
              <Command.Item value={commands.dashboard} onSelect={pick(() => void host.openExternal(dashboardUrl))}>
                {t("palette.dashboard")}
              </Command.Item>
            )}
            <Command.Item value={commands.sidebar} onSelect={pick(toggleSidebar)}>
              {projectId ? t("nav.conversations") : canvasMode ? t("palette.browse") : t("palette.sidebar")} <span className="ml-auto"><Kbd>{mod} + B</Kbd></span>
            </Command.Item>
            <Command.Item value={commands.panel} onSelect={pick(toggleBoard)}>
              {canvasMode ? t("palette.switch") : t("palette.panel")} <span className="ml-auto"><Kbd>{mod} + Shift + B</Kbd></span>
            </Command.Item>
          </Command.Group>
          {!canvasMode && <Command.Group heading={t("palette.tabs")}>
            {BOARD_TABS.map((tab, i) => (
              <Command.Item key={tab} value={`tab ${BOARD_TAB_LABELS[tab]}`} onSelect={pick(() => setBoardTab(tab))}>
                {BOARD_TAB_LABELS[tab]}{i < 9 ? <span className="ml-auto"><Kbd>{mod} + {i + 1}</Kbd></span> : null}
              </Command.Item>
            ))}
          </Command.Group>}
          {(!projectId && (!canvasMode || query.trim().length >= 2)) && (projects.data?.length ?? 0) > 0 && (
            <Command.Group heading={t("home.view.projects")}>
              {projects.data!.map((p) => (
                <Command.Item key={p.id} value={`project ${p.name}`} onSelect={pick(() => setActiveProject(p.id))}>
                  {p.name}
                </Command.Item>
              ))}
            </Command.Group>
          )}
          {!canvasMode && query.trim().length < 2 && (threads.data?.length ?? 0) > 0 && (
            <Command.Group heading={t("palette.chats")}>
              {threads.data!.filter(thread => !projectId || thread.projectId === projectId).map((thread) => (
                <Command.Item key={thread.id} value={`thread ${thread.title} ${thread.id}`} onSelect={pick(() => { if (setActiveProject(thread.projectId ?? null)) setActiveThread(thread.id); })}>
                  <span className="truncate">{thread.title || t("palette.untitled")}</span>
                  {thread.pinned && <span className="ml-auto text-[10px] text-muted">{t("palette.pinned")}</span>}
                </Command.Item>
              ))}
            </Command.Group>
          )}
          {query.trim().length >= 2 && search.data && <>
            {search.data.pages[0]?.titles.length ? <Command.Group heading={t("palette.matches")}>
              {search.data.pages[0].titles.filter(thread => !projectId || thread.projectId === projectId).map((thread) => <Command.Item key={`title-${thread.id}`} value={`${query} ${thread.title}`} onSelect={() => openChatSearchResult(thread)}>{thread.title || t("palette.untitled")}{thread.archived && <span className="ml-auto text-xs text-muted">{t("common.archived")}</span>}</Command.Item>)}
            </Command.Group> : null}
            {[...searchGroups.entries()].map(([threadId, group]) => <Command.Group key={threadId} heading={`${t("palette.messages")} · ${group.title}`}>
              {group.hits.map(({ id, snippet, thread }) => <Command.Item key={id} value={`${query} ${thread.title} ${id}`} onSelect={() => openChatSearchResult(thread, id)}>
                <span className="block min-w-0 truncate text-xs text-muted">{snippet}</span>
              </Command.Item>)}
            </Command.Group>)}
            {search.hasNextPage && <Command.Group heading={t("palette.more")}><Command.Item value={`${query} load more messages`} onSelect={() => void search.fetchNextPage()}>{search.isFetchingNextPage ? t("common.loading") : t("palette.loadMore")}</Command.Item></Command.Group>}
          </>}
          {query.trim().length >= 2 && search.isPending && <Command.Group heading={t("palette.search")}><Command.Item disabled value={`${query} loading`}>{t("palette.searching")}</Command.Item></Command.Group>}
          {query.trim().length >= 2 && search.isError && <Command.Group heading={t("palette.search")}><Command.Item value={`${query} retry search`} onSelect={() => void search.refetch()}>{t("palette.failed")}</Command.Item></Command.Group>}
        </Command.List>
      </Command>
    </Dialog>
  );
}
