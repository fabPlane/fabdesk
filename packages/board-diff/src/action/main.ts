/**
 * Entry point of the PCB diff GitHub Action (`packages/board-diff/action.yml`).
 *
 * Finds the `.kicad_pcb` files that differ between two commits, draws each one before and after,
 * publishes the drawings to an assets branch and keeps one pull-request comment up to date.
 * Node built-ins only, so the same file can be bundled for Node when the action moves to its own
 * repository.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBoardReports,
  findStickyComment,
  renderMarkdown,
  type BoardFileChange,
  type BoardImageName,
  type BoardReport,
  type IssueComment,
  type RenderOptions,
} from "./report";

const env = (name: string) => (process.env[name] ?? "").trim();
const flag = (name: string, fallback: boolean) => (env(name) ? /^(1|true|yes|on)$/i.test(env(name)) : fallback);
const notice = (text: string) => console.log(`::notice title=PCB diff::${text.replace(/\r?\n/g, " ")}`);
const warn = (text: string) => console.log(`::warning title=PCB diff::${text.replace(/\r?\n/g, " ")}`);

const serverUrl = env("GITHUB_SERVER_URL") || "https://github.com";
const apiUrl = env("GITHUB_API_URL") || "https://api.github.com";
const repository = env("GITHUB_REPOSITORY");
const token = env("PCB_DIFF_TOKEN");
const MAX_BUFFER = 512 * 1024 * 1024;

function git(args: string[], opts: { env?: Record<string, string>; allowFail?: boolean } = {}): string | undefined {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    env: { ...process.env, ...opts.env },
  });
  if (result.status === 0) return result.stdout;
  if (opts.allowFail) return undefined;
  throw new Error(`git ${args[0]} failed: ${(result.stderr || result.error?.message || "").trim()}`);
}

/**
 * Network git commands authenticate with the action's token. The empty value first clears any
 * header `actions/checkout` persisted, so the request never carries two Authorization headers.
 */
function remoteArgs(): string[] {
  if (!token) return [];
  const key = `http.${serverUrl}/.extraheader`;
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return ["-c", `${key}=`, "-c", `${key}=AUTHORIZATION: basic ${basic}`];
}
const remoteUrl = () => `${serverUrl}/${repository}.git`;

function fetchRef(ref: string): string | undefined {
  if (git([...remoteArgs(), "fetch", "--quiet", "--no-tags", "--depth=1", remoteUrl(), ref], { allowFail: true }) === undefined) return undefined;
  return git(["rev-parse", "FETCH_HEAD"])?.trim();
}

/** Resolve a commit, fetching it shallowly when the checkout does not have it. */
function resolveCommit(ref: string): string {
  if (ref.startsWith("-") || /[\s\0]/.test(ref)) throw new Error(`invalid revision ${JSON.stringify(ref)}`);
  const local = git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], { allowFail: true })?.trim();
  if (local) return local;
  const fetched = fetchRef(ref);
  if (!fetched) throw new Error(`could not resolve or fetch revision ${ref}`);
  return fetched;
}

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "fabplane-pcb-diff",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status} ${(await response.text()).slice(0, 200)}`);
  return (await response.json()) as T;
}

type GithubEvent = {
  pull_request?: {
    number: number;
    base: { sha: string; repo?: { full_name?: string } | null };
    head: { sha: string; repo?: { full_name?: string } | null };
  };
  before?: string;
  after?: string;
};

function readEvent(): GithubEvent {
  const path = env("GITHUB_EVENT_PATH");
  if (!path) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as GithubEvent;
  } catch {
    return {};
  }
}

async function resolveRange(event: GithubEvent): Promise<{ base: string; head: string } | undefined> {
  const headInput = env("PCB_DIFF_HEAD"), baseInput = env("PCB_DIFF_BASE");
  const pr = event.pull_request;
  const headRef = headInput || pr?.head.sha || event.after || env("GITHUB_SHA") || "HEAD";
  let baseRef = baseInput;
  if (!baseRef && pr) {
    // Compare against where the branch forked, so changes that landed on the base branch since
    // then do not show up as this pull request undoing them.
    try {
      const compare = await api<{ merge_base_commit?: { sha?: string } }>(
        "GET",
        `/repos/${repository}/compare/${pr.base.sha}...${headRef}?per_page=1`,
      );
      baseRef = compare.merge_base_commit?.sha ?? "";
    } catch (error) {
      warn(`could not look up the merge base, comparing with the base branch tip instead (${(error as Error).message})`);
    }
    baseRef ||= pr.base.sha;
  }
  if (!baseRef && event.before && !/^0+$/.test(event.before)) {
    // A force push can leave `before` unreachable; that is no reason to fail the job.
    const before = tryResolveCommit(event.before);
    if (!before) {
      notice(`the previous commit ${event.before.slice(0, 10)} of this push is no longer available; nothing to compare.`);
      return undefined;
    }
    return { base: before, head: resolveCommit(headRef) };
  }
  if (!baseRef) return undefined;
  return { base: resolveCommit(baseRef), head: resolveCommit(headRef) };
}

function tryResolveCommit(ref: string): string | undefined {
  try {
    return resolveCommit(ref);
  } catch {
    return undefined;
  }
}

function pathspecs(): string[] {
  const patterns = env("PCB_DIFF_PATHS").split(/[\n,]+/).map((p) => p.trim()).filter(Boolean);
  return (patterns.length ? patterns : ["**/*.kicad_pcb"]).map((p) => (p.startsWith("!") ? `:(glob,exclude)${p.slice(1)}` : `:(glob)${p}`));
}

function changedBoards(base: string, head: string): BoardFileChange[] {
  const raw = git(["diff", "--name-status", "-z", "--find-renames", "--no-ext-diff", base, head, "--", ...pathspecs()]) ?? "";
  const fields = raw.split("\0").filter(Boolean);
  // `cat-file blob` returns the stored bytes: no textconv, no smudge filter, no pager.
  const show = (rev: string, path: string) => git(["cat-file", "blob", `${rev}:${path}`]);
  const changes: BoardFileChange[] = [];
  for (let i = 0; i < fields.length; ) {
    const status = fields[i++]!;
    const first = fields[i++];
    if (!first) break;
    if (status.startsWith("R") || status.startsWith("C")) {
      const next = fields[i++];
      if (!next) break;
      const copied = status.startsWith("C");
      changes.push({
        path: next,
        status: copied ? "added" : "renamed",
        ...(copied ? {} : { previousPath: first, before: show(base, first) ?? "" }),
        after: show(head, next) ?? "",
      });
    } else if (status === "A") {
      changes.push({ path: first, status: "added", after: show(head, first) ?? "" });
    } else if (status === "D") {
      changes.push({ path: first, status: "removed", before: show(base, first) ?? "" });
    } else {
      changes.push({ path: first, status: "modified", before: show(base, first) ?? "", after: show(head, first) ?? "" });
    }
  }
  return changes.filter((change) => /\.kicad_pcb$/i.test(change.path));
}

type WrittenImage = { report: BoardReport; name: BoardImageName; file: string; relative: string };

/**
 * Write every drawing as SVG, plus PNG when `rsvg-convert` is on the PATH (GitHub's mobile apps
 * and e-mail do not show SVG). A drawing that fails to convert, or takes too long, is published
 * as SVG instead of failing the job. `PCB_DIFF_RSVG_CONVERT` overrides the converter command.
 */
function writeImages(reports: BoardReport[], outDir: string, wantPng: boolean): { images: WrittenImage[]; png: boolean } {
  const converter = env("PCB_DIFF_RSVG_CONVERT") || "rsvg-convert";
  const png = wantPng && spawnSync(converter, ["--version"], { stdio: "ignore" }).status === 0;
  if (wantPng && !png) warn("rsvg-convert is not installed, publishing SVG drawings instead of PNG");
  const images: WrittenImage[] = [];
  let failedConversions = 0;
  for (const report of reports) {
    for (const [name, svg] of Object.entries(report.images) as [BoardImageName, string][]) {
      const dir = join(outDir, report.slug);
      mkdirSync(dir, { recursive: true });
      const svgFile = join(dir, `${name}.svg`);
      writeFileSync(svgFile, svg);
      if (!png) {
        images.push({ report, name, file: svgFile, relative: `${report.slug}/${name}.svg` });
        continue;
      }
      const pngFile = join(dir, `${name}.png`);
      const converted = spawnSync(converter, ["--width", "1200", "--keep-aspect-ratio", "--output", pngFile, svgFile], {
        stdio: ["ignore", "ignore", "pipe"],
        encoding: "utf8",
        timeout: 120_000,
      });
      if (converted.status === 0) {
        images.push({ report, name, file: pngFile, relative: `${report.slug}/${name}.png` });
      } else {
        failedConversions += 1;
        console.log(`rsvg-convert failed on ${report.path} (${name}): ${(converted.stderr || converted.error?.message || `signal ${converted.signal}`).trim()}`);
        images.push({ report, name, file: svgFile, relative: `${report.slug}/${name}.svg` });
      }
    }
  }
  if (failedConversions) warn(`${failedConversions} drawing(s) could not be converted to PNG and are published as SVG`);
  return { images, png };
}

/**
 * Commit the drawings under `<folder>/` on the assets branch and return the commit, without
 * touching the checkout: blobs and a private index only. Earlier drawings for the same folder are
 * replaced. Retries when another run pushed first.
 */
function publishImages(images: WrittenImage[], branch: string, folder: string): string | undefined {
  const index = join(mkdtempSync(join(tmpdir(), "pcb-diff-index-")), "index");
  const identity = {
    GIT_INDEX_FILE: index,
    GIT_AUTHOR_NAME: "github-actions[bot]",
    GIT_AUTHOR_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
    GIT_COMMITTER_NAME: "github-actions[bot]",
    GIT_COMMITTER_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
  };
  let failure = "";
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const tip = fetchRef(`refs/heads/${branch}`);
    git(tip ? ["read-tree", tip] : ["read-tree", "--empty"], { env: identity });
    git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", folder], { env: identity });
    for (const image of images) {
      const blob = git(["hash-object", "-w", "--", image.file])!.trim();
      git(["update-index", "--add", "--cacheinfo", `100644,${blob},${folder}/${image.relative}`], { env: identity });
    }
    const tree = git(["write-tree"], { env: identity })!.trim();
    // A re-run with identical drawings links to the existing commit instead of adding one.
    if (tip && git(["rev-parse", `${tip}^{tree}`])!.trim() === tree) return tip;
    const commit = git(
      ["commit-tree", tree, ...(tip ? ["-p", tip] : []), "-m", `PCB diff drawings for ${folder}`],
      { env: identity },
    )!.trim();
    const push = spawnSync("git", [...remoteArgs(), "push", "--quiet", remoteUrl(), `${commit}:refs/heads/${branch}`], { encoding: "utf8" });
    if (push.status === 0) return commit;
    failure = (push.stderr || "").trim();
    if (!/non-fast-forward|fetch first|rejected/i.test(failure)) break;
  }
  warn(`could not publish drawings to the ${branch} branch (${failure.split("\n").pop() ?? "push failed"}). The job needs "contents: write"; pull requests from forks never get it.`);
  return undefined;
}

async function upsertComment(pr: number, body: string, createIfMissing: boolean): Promise<{ result: "created" | "updated" | "skipped"; url: string }> {
  let existing: IssueComment | undefined;
  for (let page = 1; page <= 20 && !existing; page += 1) {
    const comments = await api<IssueComment[]>("GET", `/repos/${repository}/issues/${pr}/comments?per_page=100&page=${page}`);
    existing = findStickyComment(comments);
    if (comments.length < 100) break;
  }
  if (existing) {
    const updated = await api<IssueComment>("PATCH", `/repos/${repository}/issues/comments/${existing.id}`, { body });
    return { result: "updated", url: updated.html_url ?? existing.html_url ?? "" };
  }
  if (!createIfMissing) return { result: "skipped", url: "" };
  const created = await api<IssueComment>("POST", `/repos/${repository}/issues/${pr}/comments`, { body });
  return { result: "created", url: created.html_url ?? "" };
}

/** GitHub rejects comments over 65536 characters; shed detail until the report fits. */
function renderWithinLimit(reports: BoardReport[], opts: RenderOptions): string {
  const steps: Pick<RenderOptions, "maxPartRows" | "maxNetNames" | "maxBoardsWithImages">[] = [
    {},
    { maxPartRows: 10, maxNetNames: 10 },
    { maxPartRows: 3, maxNetNames: 3, maxBoardsWithImages: 4 },
  ];
  let body = "";
  for (const step of steps) {
    body = renderMarkdown(reports, { ...opts, ...step });
    if (body.length <= 60000) return body;
  }
  return `${body.slice(0, 60000)}\n\n… truncated; see the workflow run for the full report.`;
}

function setOutput(name: string, value: string): void {
  const file = env("GITHUB_OUTPUT");
  if (!file) return;
  // A random delimiter, so no value (board paths come from the pull request) can end the block early.
  const delimiter = `PCB_DIFF_${randomUUID()}`;
  appendFileSync(file, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
}

/** Pull requests from forks run with a read-only token and no secrets under `pull_request`. */
function isForkPullRequest(event: GithubEvent): boolean {
  const head = event.pull_request?.head.repo?.full_name;
  return env("GITHUB_EVENT_NAME") === "pull_request" && !!head && !!repository && head.toLowerCase() !== repository.toLowerCase();
}

async function main(): Promise<void> {
  if (git(["rev-parse", "--git-dir"], { allowFail: true }) === undefined) {
    throw new Error(`${process.cwd()} is not a git repository. Run actions/checkout before this action, or set \`working-directory\` to the checkout.`);
  }
  const event = readEvent();
  const outDir = env("PCB_DIFF_OUT") || join(env("RUNNER_TEMP") || tmpdir(), "pcb-diff");
  mkdirSync(outDir, { recursive: true });
  setOutput("report-dir", outDir);

  const range = await resolveRange(event);
  if (!range) {
    notice("nothing to compare: no base revision for this event. Pass the `base` input to compare two revisions.");
    setOutput("changed-boards", "0");
    setOutput("boards", "[]");
    setOutput("comment-url", "");
    return;
  }
  const reports = buildBoardReports(changedBoards(range.base, range.head));
  const changed = reports.filter((report) => report.hasDesignChange);
  setOutput("changed-boards", String(changed.length));
  setOutput("boards", JSON.stringify(changed.map((report) => report.path)));

  const { images } = writeImages(changed, outDir, env("PCB_DIFF_IMAGE_FORMAT").toLowerCase() !== "svg");
  writeFileSync(
    join(outDir, "report.json"),
    `${JSON.stringify({ base: range.base, head: range.head, boards: reports.map(({ images: _drawings, ...rest }) => rest) }, null, 2)}\n`,
  );

  const prNumber = Number(env("PCB_DIFF_PR")) || event.pull_request?.number || 0;
  const branch = env("PCB_DIFF_ASSETS_BRANCH");
  const folder = prNumber ? `pr-${prNumber}` : `commit-${range.head.slice(0, 12)}`;
  const fork = isForkPullRequest(event);
  if (fork) notice("pull request from a fork: its token is read-only, so the report is in the job summary and the drawings are in the workflow artifact.");
  const mayPublish = !fork && !!branch && images.length > 0 && (prNumber > 0 || env("GITHUB_EVENT_NAME") === "workflow_dispatch");
  const assetCommit = mayPublish ? publishImages(images, branch, folder) : undefined;
  const urls = new Map<string, string>();
  if (assetCommit) {
    for (const image of images) {
      const path = `${folder}/${image.relative}`.split("/").map(encodeURIComponent).join("/");
      urls.set(`${image.report.slug}/${image.name}`, `${serverUrl}/${repository}/blob/${assetCommit}/${path}?raw=true`);
    }
  }
  const runUrl = env("GITHUB_RUN_ID") ? `${serverUrl}/${repository}/actions/runs/${env("GITHUB_RUN_ID")}` : "";
  const body = renderWithinLimit(reports, {
    ...(env("PCB_DIFF_TITLE") ? { title: env("PCB_DIFF_TITLE") } : {}),
    base: range.base,
    head: range.head,
    imageUrl: (report, name) => urls.get(`${report.slug}/${name}`),
    ...(runUrl && flag("PCB_DIFF_UPLOAD_ARTIFACT", true)
      ? { artifactNote: `Drawings were not published inline; download them from the [workflow run](${runUrl}) artifacts.` }
      : {}),
  });

  writeFileSync(join(outDir, "comment.md"), body);
  const summary = env("GITHUB_STEP_SUMMARY");
  if (summary) appendFileSync(summary, `${body}\n`);
  console.log(`PCB diff ${range.base.slice(0, 10)} → ${range.head.slice(0, 10)}: ${changed.length} changed board(s), ${reports.length - changed.length} touched without design changes`);
  for (const report of changed) console.log(`  ${report.path}: ${report.headline}`);

  let commentUrl = "";
  if (prNumber && !fork && flag("PCB_DIFF_COMMENT", true)) {
    try {
      // With no board changes, only refresh a comment that an earlier push created.
      const comment = await upsertComment(prNumber, body, changed.length > 0);
      commentUrl = comment.url;
      console.log(`Pull request comment ${comment.result}${comment.url ? `: ${comment.url}` : ""}`);
    } catch (error) {
      warn(`could not write the pull request comment (${(error as Error).message}). The job needs "pull-requests: write"; pull requests from forks never get it. The report is in the job summary.`);
    }
  }
  setOutput("comment-url", commentUrl);
}

main().catch((error: unknown) => {
  console.log(`::error title=PCB diff::${(error instanceof Error ? error.message : String(error)).replace(/\r?\n/g, " ")}`);
  process.exit(1);
});
