import { useLanguage } from "../i18n/LanguageProvider";
import { useCore, useProjectGitHub, useProjects, useWorkConnection, useWorkMutations, useWorkOverview, useWorkRepos } from "@fabdesk/client-core";
import { suggestRepoName, type AttentionItem, type AttentionReason, type ProjectSummary, type TeamMember, type WorkActor, type WorkConnection, type WorkEvent, type WorkRepo, type WorkScope } from "@fabdesk/protocol";
import { useMemo, useState } from "react";
import { Icon } from "../components/Icon";
import { Badge, Button, Dialog, EmptyState, Input, Select, Spinner } from "../components/ui";
import { WorkspaceMenu } from "../layout/WorkspaceMenu";
import type { Locale } from "../i18n/locales";
import type { Message } from "../i18n/catalogs";
import "./work-hub.css";

type Connected = Extract<WorkConnection, { connected: true }>;

const REASONS: Record<AttentionReason, { tone: "accent" | "warning" | "danger" | "success" | "neutral" }> = {
  review_requested: { tone: "accent" },
  changes_requested: { tone: "warning" },
  checks_failing: { tone: "danger" },
  merge_conflict: { tone: "danger" },
  ready_to_merge: { tone: "success" },
  assigned: { tone: "neutral" },
};

const SCOPE_KEY = "fabdesk.work.scope";

function ago(iso: string, locale: Locale): string {
  const date = new Date(iso);
  const minutes = Math.round((Date.now() - date.getTime()) / 60000);
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" });
  if (minutes < 1) return relative.format(0, "second");
  if (minutes < 60) return relative.format(-minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return relative.format(-hours, "hour");
  const days = Math.round(hours / 24);
  if (days < 7) return relative.format(-days, "day");
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function Avatar({ actor, size = 22 }: { actor: WorkActor | null; size?: number }) {
  return actor?.avatarUrl
    ? <img className="fd-work-avatar" src={actor.avatarUrl} alt="" width={size} height={size} loading="lazy" referrerPolicy="no-referrer" />
    : <span className="fd-work-avatar" style={{ width: size, height: size }} aria-hidden="true"><Icon name="user" width={size - 8} height={size - 8} /></span>;
}

/** A row that opens its GitHub page in the browser. */
function ExternalRow({ url, className, children, label }: { url: string; className?: string; children: React.ReactNode; label?: string }) {
  const { host } = useCore();
  return <button type="button" className={className} aria-label={label} onClick={() => void host.openExternal(url)}>{children}</button>;
}

function eventText(event: WorkEvent, t: (key: Message) => string): string {
  const kind = event.kind !== "review" ? event.kind
    : event.review === "approved" ? "approved" : event.review === "changes_requested" ? "requested" : "review";
  return t(`work.${kind}`).replace("{id}", event.number ? `#${event.number}` : "");
}

function dayLabel(iso: string, locale: Locale): string {
  const date = new Date(iso), today = new Date();
  today.setHours(0, 0, 0, 0);
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (date >= today) return relative.format(0, "day");
  today.setDate(today.getDate() - 1);
  if (date >= today) return relative.format(-1, "day");
  return date.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}

/** How to get the GitHub CLI on the machine the core runs on. */
function installCommand(platform: string): string | null {
  return platform === "darwin" ? "brew install gh" : platform === "win32" ? "winget install --id GitHub.cli" : null;
}

function ConnectCard({ connection }: { connection: Extract<WorkConnection, { connected: false }> }) {
  const { t } = useLanguage();
  const { update, recheck } = useWorkMutations();
  const { host } = useCore();
  const [step, setStep] = useState<"idle" | "allow" | "setup">("idle");
  const [tokenOpen, setTokenOpen] = useState(false);
  const [token, setToken] = useState("");
  const install = installCommand(host.platform);
  const error = update.isError ? errorText(update.error, t("work.error")) : connection.reason !== "missing" ? connection.message : null;
  // After "Check again" finds a signed-in CLI, go straight to asking for permission.
  const check = () => recheck.mutate(undefined, { onSuccess: (next) => { if (!next.connected && next.cli === "ready") setStep("allow"); } });
  return <section className="fd-work-connect" aria-label={t("work.connect")}>
    <div className="fd-work-connect-lead">
      <div><h2>{t("work.connect")}</h2><p>{t("work.lead")}</p></div>
      {step === "idle" && <Button variant="primary" onClick={() => setStep(connection.cli === "ready" ? "allow" : "setup")}>{t("work.connect")}</Button>}
    </div>
    {step === "allow" && <div className="fd-work-connect-step" role="group" aria-label={t("work.cli")}>
      <p>{t("work.allowPrompt")}</p>
      <div className="fd-work-publish-actions"><Button variant="primary" disabled={update.isPending} onClick={() => update.mutate({ useCli: true })}>{update.isPending ? t("work.connecting") : t("work.allow")}</Button><Button disabled={update.isPending} onClick={() => setStep("idle")}>{t("work.later")}</Button></div>
    </div>}
    {step === "setup" && <div className="fd-work-connect-step">
      <ol>
        {connection.cli === "not_installed" && <li>{t("work.install")} {install ? <code>{install}</code> : <button type="button" className="fd-work-link" onClick={() => void host.openExternal("https://cli.github.com")}>cli.github.com</button>}</li>}
        <li>{t("work.terminal")} <code>gh auth login</code></li>
      </ol>
      <div className="fd-work-publish-actions"><Button variant="primary" disabled={recheck.isPending} onClick={check}>{recheck.isPending ? t("work.checking") : t("work.recheck")}</Button><Button onClick={() => setStep("idle")}>{t("common.cancel")}</Button></div>
      {recheck.isSuccess && !recheck.isPending && !recheck.data.connected && recheck.data.cli !== "ready" && <p role="status" className="fd-work-hint">{recheck.data.cli === "not_installed" ? t("work.missingCli") : t("work.loginRequired")}</p>}
    </div>}
    {error && <p role="alert" className="fd-work-error">{error}</p>}
    {tokenOpen ? <form onSubmit={(event) => { event.preventDefault(); if (token.trim()) update.mutate({ token: token.trim() }, { onSuccess: () => setToken("") }); }}>
      <Input type="password" autoComplete="off" spellCheck={false} autoFocus aria-label={t("work.token")} placeholder={t("work.token")} value={token} onChange={event => setToken(event.target.value)} />
      <Button type="submit" disabled={!token.trim() || update.isPending}>{update.isPending ? t("work.checking") : t("work.link")}</Button>
      <button type="button" className="fd-work-link" onClick={() => void host.openExternal("https://github.com/settings/tokens/new?scopes=repo,read:org&description=fabPlane")}>{t("work.createToken")}</button>
    </form> : <button type="button" className="fd-work-link fd-work-connect-alt" onClick={() => setTokenOpen(true)}>{t("work.useToken")}</button>}
  </section>;
}

function AccountsMenu({ connection }: { connection: Connected }) {
  const { t } = useLanguage();
  const { update, disconnect } = useWorkMutations();
  const watched = connection.owners.filter(owner => owner.watched).map(owner => owner.login);
  const toggle = (login: string) => update.mutate({ watched: watched.includes(login) ? watched.filter(item => item !== login) : [...watched, login] });
  return <WorkspaceMenu className="fd-work-accounts" label={<><Avatar actor={connection.viewer} size={18} /><span>{t("work.accounts")} ({watched.length})</span><Icon name="chevronDown" width={14} height={14} /></>}>
    <div className="fd-menu-caption">{t("work.watch")}</div>
    {connection.owners.map(owner => <label key={owner.login} className="fd-work-owner">
      <input type="checkbox" checked={owner.watched} disabled={update.isPending} onChange={() => toggle(owner.login)} />
      <Avatar actor={owner} size={18} /><span>{owner.login}</span>{owner.kind === "user" && <small>{t("work.you")}</small>}
    </label>)}
    <div className="fd-menu-divider" />
    <div className="fd-menu-caption">{t("work.signedIn").replace("{user}", () => connection.viewer.login)} · {connection.source === "gh" ? "GitHub CLI" : t("work.savedToken")}</div>
    <button onClick={() => disconnect.mutate()}><Icon name="close" width={16} height={16} />{connection.source === "token" ? t("work.forget") : t("work.disconnect")}</button>
  </WorkspaceMenu>;
}

function AttentionList({ items, limit = 8, onShowAll }: { items: AttentionItem[]; limit?: number; onShowAll?: (() => void) | undefined }) {
  const { t, locale } = useLanguage();
  const [all, setAll] = useState(false);
  if (!items.length) return <p className="fd-work-empty">{t("work.none")}</p>;
  return <><ul className="fd-work-list">{(all ? items : items.slice(0, limit)).map(item => <li key={item.id}>
    <ExternalRow url={item.url} className="fd-work-row">
      <Icon name={item.kind === "pull_request" ? "route" : "checkCircle"} width={17} height={17} />
      <span className="fd-work-row-copy">
        <strong>{item.title}</strong>
        <small>{item.repo}#{item.number}{item.author ? ` · ${item.author.login}` : ""} · {t("work.updated")} {ago(item.updatedAt, locale)}{item.draft ? ` · ${t("project.draft")}` : ""}</small>
      </span>
      <span className="fd-work-reasons">{item.reasons.map(reason => <Badge key={reason} tone={REASONS[reason].tone}>{t(`work.${reason}`)}</Badge>)}</span>
    </ExternalRow>
  </li>)}</ul>
  {!all && items.length > limit && <Button size="sm" variant="ghost" className="fd-work-show-more" onClick={onShowAll ?? (() => setAll(true))}>{t("work.showAll")} ({items.length})</Button>}</>;
}

function Feed({ events, limit = 40, onShowAll }: { events: WorkEvent[]; limit?: number; onShowAll?: (() => void) | undefined }) {
  const { t, locale } = useLanguage();
  const [shown, setShown] = useState(limit);
  const days = useMemo(() => {
    const groups: Array<{ day: string; events: WorkEvent[] }> = [];
    for (const event of events.slice(0, shown)) {
      const day = dayLabel(event.at, locale), last = groups.at(-1);
      if (last?.day === day) last.events.push(event); else groups.push({ day, events: [event] });
    }
    return groups;
  }, [events, shown, locale]);
  if (!events.length) return <p className="fd-work-empty">{t("work.quiet")}</p>;
  return <>
    {days.map(group => <div key={group.day} className="fd-work-day">
      <h3>{group.day}</h3>
      <ul className="fd-work-feed">{group.events.map(event => <li key={event.id}>
        <ExternalRow url={event.url} className="fd-work-event">
          <Avatar actor={event.actor} />
          <span className="fd-work-row-copy">
            <span><b>{event.actor?.login ?? event.actorName ?? t("work.someone")}</b> {eventText(event, t)} <em>{event.title}</em></span>
            <small>{event.repo} · {new Date(event.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</small>
          </span>
        </ExternalRow>
      </li>)}</ul>
    </div>)}
    {events.length > shown && <Button size="sm" variant="ghost" onClick={onShowAll ?? (() => setShown(shown + 60))}>{onShowAll ? t("work.allActivity") : t("work.older")}</Button>}
  </>;
}

function Team({ members, sinceDays, limit, onShowAll }: { members: TeamMember[]; sinceDays: number; limit?: number | undefined; onShowAll?: (() => void) | undefined }) {
  const { t, locale } = useLanguage();
  if (!members.length) return <p className="fd-work-empty">{t("work.inactive").replace("{days}", String(sinceDays))}</p>;
  const shown = limit ? members.slice(0, limit) : members;
  return <><ul className="fd-work-team">{shown.map(member => {
    const counts = [
      member.commits && `${t("work.commits")} (${member.commits})`,
      member.pullRequests && `${t("work.prUpdates")} (${member.pullRequests})`,
      member.reviews && `${t("work.reviews")} (${member.reviews})`,
      member.issues && `${t("work.issueUpdates")} (${member.issues})`,
    ].filter(Boolean).join(" · ");
    return <li key={member.login}>
      <div className="fd-work-member"><Avatar actor={member} size={28} /><span className="fd-work-row-copy"><strong>{member.login}</strong><small>{t("work.active")} {ago(member.lastActiveAt, locale)} · {counts}</small></span></div>
      <ExternalRow url={member.latest.url} className="fd-work-member-latest"><span>{t("work.latest")} · {eventText(member.latest, t)} <em>{member.latest.title}</em></span></ExternalRow>
      {member.openPullRequests.slice(0, 3).map(pr => <ExternalRow key={pr.url} url={pr.url} className="fd-work-member-latest"><span>{t("work.openItems")} · <em>{pr.title}</em> · {pr.repo.split("/")[1]}#{pr.number}{pr.draft ? ` · ${t("project.draft")}` : ""}</span></ExternalRow>)}
      {member.openPullRequests.length > 3 && <small className="fd-work-more">+{member.openPullRequests.length - 3} {t("work.openItems")} PR</small>}
    </li>;
  })}</ul>{members.length > shown.length && onShowAll && <Button size="sm" variant="ghost" className="fd-work-show-more" onClick={onShowAll}>{t("work.showAll")} ({members.length})</Button>}</>;
}

type RepoAction = (url: string, purpose: "import" | "share") => void;

function Repositories({ scope, enabled, onImport }: { scope: WorkScope; enabled: boolean; onImport?: RepoAction | undefined }) {
  const { t } = useLanguage();
  const repos = useWorkRepos(enabled);
  const [query, setQuery] = useState("");
  const [all, setAll] = useState(false);
  const inScope = (repos.data?.repos ?? []).filter(repo => scope === "all" || repo.hardware);
  const needle = query.trim().toLowerCase();
  const matches = inScope.filter(repo => !needle || `${repo.fullName} ${repo.description ?? ""} ${repo.language ?? ""} ${repo.hardwareSignals.join(" ")}`.toLowerCase().includes(needle));
  const hardware = (repos.data?.repos ?? []).filter(repo => repo.hardware).length;
  const visible = all || needle ? matches : matches.slice(0, 12);
  return <section aria-label={t("work.repos")}>
    <div className="fd-work-heading"><h2>{scope === "hardware" ? t("work.hardwareRepos") : t("work.repos")}</h2>{repos.data && <span>{t("work.hardware")} ({hardware}/{repos.data.repos.length})</span>}</div>
    {repos.isPending ? <p role="status" className="fd-work-empty"><Spinner /> {t("work.scanning")}</p> : repos.isError ? <p role="alert" className="fd-work-error">{errorText(repos.error, t("work.error"))} <Button size="sm" variant="ghost" onClick={() => void repos.refetch()}>{t("common.retry")}</Button></p> : <>
      <label className="fd-home-search"><Icon name="search" width={18} height={18} /><Input aria-label={t("work.find")} placeholder={t("work.find") + "…"} value={query} onChange={event => setQuery(event.target.value)} /></label>
      {!matches.length ? <p className="fd-work-empty">{needle ? t("work.noMatches") : scope === "hardware" ? t("work.noHardware") : t("work.noRepos")}</p>
        : <ul className="fd-work-repos">{visible.map(repo => <RepoCard key={repo.fullName} repo={repo} onImport={onImport} />)}</ul>}
      {!all && !needle && matches.length > visible.length && <Button size="sm" variant="ghost" onClick={() => setAll(true)}>{t("work.showAll")} ({matches.length})</Button>}
      {!!repos.data.truncated.length && <p className="fd-work-hint">{t("work.truncated").replace("{accounts}", () => repos.data.truncated.join(", "))}</p>}
    </>}
  </section>;
}

function RepoCard({ repo, onImport }: { repo: WorkRepo; onImport?: RepoAction | undefined }) {
  const { t, locale } = useLanguage();
  return <li className="fd-work-repo-item">{onImport && <span className="fd-work-repo-actions">
    <Button size="sm" className="fd-work-repo-share" title={t("work.shareHint").replace("{repo}", () => repo.fullName)} onClick={() => onImport(repo.url, "share")}><Icon name="share" width={14} height={14} />{t("work.share")}</Button>
    <Button size="sm" variant="ghost" className="fd-work-repo-import" title={t("work.copy").replace("{repo}", () => repo.fullName)} onClick={() => onImport(repo.url, "import")}><Icon name="download" width={14} height={14} />{t("project.import")}</Button>
  </span>}<ExternalRow url={repo.url} className="fd-work-repo">
    <span className="fd-work-repo-title"><Icon name={repo.hardware ? "pcb" : "folder"} width={16} height={16} /><strong>{repo.fullName}</strong>{repo.private && <Badge>{t("work.private")}</Badge>}{repo.archived && <Badge>{t("common.archived")}</Badge>}{repo.fork && <Badge>Fork</Badge>}</span>
    {repo.description && <span className="fd-work-repo-description">{repo.description}</span>}
    <small>{[repo.language, repo.pushedAt && `${t("work.commit")} ${ago(repo.pushedAt, locale)}`, repo.hardware && `${t("work.hardware")} · ${repo.hardwareSignals.slice(0, 3).join(", ")}`].filter(Boolean).join(" · ")}</small>
  </ExternalRow></li>;
}

function ProjectRow({ project, connection, onPublish }: { project: ProjectSummary; connection: Connected; onPublish: () => void }) {
  const { t } = useLanguage();
  const link = useProjectGitHub(project.id);
  const { publish } = useWorkMutations();
  // The repository exists and is this project's remote, but nothing was pushed: offer to finish.
  const unpushed = link.data?.repo && !link.data.pushed ? link.data.repo : null;
  const finishPush = () => { const [owner = "", name = ""] = (unpushed?.fullName ?? "").split("/"); publish.mutate({ projectId: project.id, input: { owner, name } }); };
  return <li className="fd-work-project">
    <Icon name="folder" width={16} height={16} />
    <span className="fd-work-row-copy"><strong>{project.name}</strong><small>{link.isPending ? t("work.checking") : publish.isError ? errorText(publish.error, t("work.error")) : unpushed ? `${unpushed.fullName} · ${t("work.notPushed")}` : link.data?.repo ? link.data.repo.fullName : link.data?.otherRemote ? t("work.otherRemote") : t("work.local")}</small></span>
    {unpushed ? <Button size="sm" disabled={publish.isPending || !connection.canPublish} title={t("work.notPushed")} onClick={finishPush}>{publish.isPending ? t("work.pushing") : t("work.finishPush")}</Button>
      : link.data?.repo ? <ExternalRow url={link.data.repo.url} className="fd-work-link" label={`${t("work.open")} · ${link.data.repo.fullName}`}>{t("work.open")}<Icon name="externalLink" width={14} height={14} /></ExternalRow>
      : link.data && !link.data.otherRemote && <Button size="sm" disabled={!connection.canPublish} title={connection.canPublish ? t("work.publishHint") : t("work.scope")} onClick={onPublish}>{t("work.move")}</Button>}
  </li>;
}

function PublishDialog({ project, connection, onClose }: { project: ProjectSummary; connection: Connected; onClose: () => void }) {
  const { t } = useLanguage();
  const { publish } = useWorkMutations();
  const { host } = useCore();
  const [owner, setOwner] = useState(connection.owners.find(item => item.watched && item.kind === "organization")?.login ?? connection.viewer.login);
  const [name, setName] = useState(suggestRepoName(project.name));
  const [isPrivate, setPrivate] = useState(true);
  const [description, setDescription] = useState("");
  const valid = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/.test(name);
  const done = publish.data?.repo;
  return <Dialog open onClose={onClose} closeDisabled={publish.isPending} title={done ? t("work.published") : `${t("work.move")} · ${project.name}`}>
    {done ? <div className="fd-work-publish">
      <p>{t("work.created").replace("{repo}", () => done.fullName)}</p>
      <div className="fd-work-publish-actions"><Button variant="primary" onClick={() => void host.openExternal(done.url)}>{t("work.open")}</Button><Button onClick={onClose}>{t("work.done")}</Button></div>
    </div> : <form className="fd-work-publish" onSubmit={(event) => {
      event.preventDefault();
      if (valid) publish.mutate({ projectId: project.id, input: { owner, name, private: isPrivate, ...(description.trim() ? { description: description.trim() } : {}) } });
    }}>
      <p>{t("work.publishHint")}</p>
      <label>{t("github.owner")}<Select value={owner} onChange={event => setOwner(event.target.value)}>{connection.owners.map(item => <option key={item.login} value={item.login}>{item.login}</option>)}</Select></label>
      <label>{t("work.name")}<Input value={name} onChange={event => setName(event.target.value)} spellCheck={false} aria-invalid={!valid} /></label>
      {!valid && <p role="alert" className="fd-work-error">{t("work.validName")}</p>}
      <label>{t("work.description")}<Input value={description} maxLength={350} onChange={event => setDescription(event.target.value)} /></label>
      <label className="fd-work-check"><input type="checkbox" checked={isPrivate} onChange={event => setPrivate(event.target.checked)} />{t("work.privateRepo")}</label>
      {!isPrivate && <p className="fd-work-hint">{t("work.publicWarning")}</p>}
      {publish.isError && <p role="alert" className="fd-work-error">{errorText(publish.error, t("work.error"))}</p>}
      <div className="fd-work-publish-actions"><Button type="submit" variant="primary" disabled={!valid || publish.isPending}>{publish.isPending ? t("work.publishing") : t("work.create").replace("{repo}", () => `${owner}/${name}`)}</Button><Button onClick={onClose} disabled={publish.isPending}>{t("common.cancel")}</Button></div>
    </form>}
  </Dialog>;
}

function LocalProjects({ connection }: { connection: Connected }) {
  const { t } = useLanguage();
  const projects = useProjects();
  const [publishing, setPublishing] = useState<ProjectSummary | null>(null);
  const [all, setAll] = useState(false);
  const list = (projects.data ?? []).filter(project => !project.isDraft).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return <section aria-label={t("work.projects")}>
    <div className="fd-work-heading"><h2>{t("work.projects")}</h2></div>
    {!list.length ? <p className="fd-work-empty">{t("work.empty")}</p>
      : <ul className="fd-work-projects">{(all ? list : list.slice(0, 6)).map(project => <ProjectRow key={project.id} project={project} connection={connection} onPublish={() => setPublishing(project)} />)}</ul>}
    {!all && list.length > 6 && <Button size="sm" variant="ghost" onClick={() => setAll(true)}>{t("work.showAll")} ({list.length})</Button>}
    {publishing && <PublishDialog key={publishing.id} project={publishing} connection={connection} onClose={() => setPublishing(null)} />}
  </section>;
}

function readScope(): WorkScope {
  try { return localStorage.getItem(SCOPE_KEY) === "hardware" ? "hardware" : "all"; } catch { return "all"; }
}

/**
 * What needs you, what changed and who is doing what, across GitHub. `compact` is the summary shown
 * under the projects on Home's Everything view; the full page adds repositories and local projects.
 */
export function WorkHub({ compact = false, onShowAll, onImportRepo }: { compact?: boolean; onShowAll?: () => void; /** Start importing a repository as a project, or sharing it on the web. */ onImportRepo?: RepoAction }) {
  const { t, locale } = useLanguage();
  const connection = useWorkConnection();
  const [scope, setScopeState] = useState<WorkScope>(readScope);
  const setScope = (next: WorkScope) => { setScopeState(next); try { localStorage.setItem(SCOPE_KEY, next); } catch { /* the choice just is not remembered */ } };
  const connected = connection.data?.connected ? connection.data : null;
  const overview = useWorkOverview(scope, !!connected);
  const { refresh } = useWorkMutations();
  const accounts = connected?.owners.filter(owner => owner.watched).map(owner => owner.login).join(", ");
  const busy = refresh.isPending || overview.isFetching;
  const more = compact ? onShowAll : undefined;
  return <div className="fd-project-home fd-work-hub" data-testid="work-hub" data-compact={compact || undefined}>
    <header>
      <div>{compact ? <h2 className="fd-work-title">{t("home.view.work")}</h2> : <h1>{t("home.view.work")}</h1>}<p>{accounts ? t("work.summary").replace("{accounts}", () => accounts) : t("work.intro")}</p></div>
      {connected && <div className="fd-home-actions">
        <div className="fd-work-scope" role="group" aria-label={t("work.repos")}>
          <button type="button" aria-pressed={scope === "hardware"} onClick={() => setScope("hardware")}><Icon name="pcb" width={15} height={15} />{t("work.hardware")}</button>
          <button type="button" aria-pressed={scope === "all"} onClick={() => setScope("all")}>{t("work.all")}</button>
        </div>
        <AccountsMenu connection={connected} />
        <Button disabled={busy} title={overview.data ? `${t("work.updated")} ${ago(overview.data.fetchedAt, locale)}` : t("work.refresh")} onClick={() => refresh.mutate(scope)}><Icon name="refresh" width={16} height={16} />{busy ? t("work.refreshing") : t("work.refresh")}</Button>
      </div>}
    </header>
    {connection.isPending ? <p role="status" className="fd-work-empty"><Spinner /> {t("work.checkGitHub")}</p>
      : connection.isError ? <EmptyState title={t("work.failed")} action={<Button onClick={() => void connection.refetch()}>{t("common.retry")}</Button>}><span role="alert">{errorText(connection.error, t("work.error"))}</span></EmptyState>
      : !connected ? <ConnectCard connection={connection.data as Extract<WorkConnection, { connected: false }>} />
      : <>
        {overview.isError && <p role="alert" className="fd-work-error">{errorText(overview.error, t("work.error"))}</p>}
        <div className="fd-work-grid">
          <div>
            <section aria-label={t("work.attention")}>
              <div className="fd-work-heading"><h2>{t("work.attention")}</h2>{overview.data && <span>{t("work.openItems")} ({overview.data.attention.length})</span>}</div>
              {overview.isPending ? <p role="status" className="fd-work-empty"><Spinner /> {t("common.loading")}</p> : overview.data && <AttentionList key={String(compact)} items={overview.data.attention} limit={compact ? 4 : 8} onShowAll={more} />}
            </section>
            <section aria-label={t("work.activity")}>
              <div className="fd-work-heading"><h2>{t("work.activity")}</h2>{overview.data && <span>{t("work.days").replace("{days}", String(overview.data.sinceDays))} · {t("work.repos")} ({overview.data.repos.length})</span>}</div>
              {overview.isPending ? <p role="status" className="fd-work-empty"><Spinner /> {t("common.loading")}</p> : overview.data && <Feed key={`${scope}:${compact}`} events={overview.data.feed} limit={compact ? 8 : 40} onShowAll={more} />}
            </section>
          </div>
          <aside>
            <section aria-label={t("work.team")}>
              <div className="fd-work-heading"><h2>{t("work.team")}</h2></div>
              {overview.isPending ? <p role="status" className="fd-work-empty"><Spinner /> {t("common.loading")}</p> : overview.data && <Team members={overview.data.team} sinceDays={overview.data.sinceDays} limit={compact ? 4 : undefined} onShowAll={more} />}
            </section>
            {!compact && <LocalProjects connection={connected} />}
          </aside>
        </div>
        {!compact && <Repositories scope={scope} enabled onImport={onImportRepo} />}
      </>}
  </div>;
}
