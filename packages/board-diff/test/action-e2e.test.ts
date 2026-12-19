/**
 * End-to-end tests of the PCB diff action: run `src/action/main.ts` as a subprocess, the way the
 * composite action does, inside temporary git repositories holding real `.kicad_pcb` files.
 *
 * The GitHub side is local: a bare repository stands in for the remote (`GITHUB_SERVER_URL` is a
 * `file://` URL, so fetching revisions and pushing the assets branch use it), and a `Bun.serve`
 * mock stands in for the REST API (`GITHUB_API_URL`).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { COMMENT_MARKER } from "../src/action/report";
import { PCB_COPPER_FROM, PCB_COPPER_TO, PCB_FROM, PCB_NO_R1, PCB_PAD_GEOMETRY, PCB_TO } from "./fixtures";

const MAIN = resolve(import.meta.dir, "../src/action/main.ts");
const ROOT = mkdtempSync(join(tmpdir(), "pcb-diff-e2e-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const HAS_RSVG = spawnSync("rsvg-convert", ["--version"], { stdio: "ignore" }).status === 0;
const ZERO = "0".repeat(40);
/** A board unlike the other fixtures, so git never pairs it with a deleted one as a rename. */
const PCB_MANY_TRACKS = PCB_NO_R1.replace(
  /\)\s*$/,
  `${Array.from({ length: 40 }, (_, i) => `  (segment (start ${i} 30) (end ${i} 35) (width 0.2) (layer "B.Cu") (net 0))`).join("\n")}\n)\n`,
);

// Keep the developer's or runner's git configuration (signing, hooks, default branch) out of it.
const GLOBAL_CONFIG = join(ROOT, "gitconfig");
writeFileSync(GLOBAL_CONFIG, "[init]\n\tdefaultBranch = main\n[protocol \"file\"]\n\tallow = always\n");
const GIT_ENV: Record<string, string> = {
  GIT_CONFIG_GLOBAL: GLOBAL_CONFIG,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr}`);
  return result.stdout.trim();
}

let counter = 0;
const freshDir = (name: string) => {
  const dir = join(ROOT, `${String(++counter).padStart(2, "0")}-${name}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

type Files = Record<string, string | null>;

/** Write files (null deletes) and commit them. */
function commit(work: string, files: Files, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    const file = join(work, path);
    if (text === null) {
      rmSync(file);
    } else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
  }
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "--allow-empty", "-m", message]);
  return git(work, ["rev-parse", "HEAD"]);
}

/** A repository with a base commit and a head commit on top of it. */
function repo(name: string, base: Files, head: Files) {
  const work = freshDir(name);
  git(work, ["init", "-q"]);
  const baseSha = commit(work, { "README.md": "# boards\n", ...base }, "base");
  const headSha = commit(work, head, "head");
  return { work, baseSha, headSha };
}

type RunResult = {
  code: number;
  stdout: string;
  outputs: Record<string, string>;
  summary: string;
  reportDir: string;
  report: { base: string; head: string; boards: { path: string; status: string; previousPath?: string; hasDesignChange: boolean; headline: string }[] } | undefined;
};

function parseOutputs(text: string): Record<string, string> {
  const outputs: Record<string, string> = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^([\w-]+)<<(.+)$/.exec(lines[i]!);
    if (!match) continue;
    const value: string[] = [];
    for (i += 1; i < lines.length && lines[i] !== match[2]; i += 1) value.push(lines[i]!);
    outputs[match[1]!] = value.join("\n");
  }
  return outputs;
}

/** Run the action entry point like the composite step does, with a clean GitHub environment. */
async function runAction(cwd: string, env: Record<string, string>): Promise<RunResult> {
  const dir = freshDir("run");
  const reportDir = join(dir, "pcb-diff");
  const outputFile = join(dir, "output"), summaryFile = join(dir, "summary");
  writeFileSync(outputFile, "");
  writeFileSync(summaryFile, "");
  const child = Bun.spawn([process.execPath, MAIN], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: ROOT,
      TMPDIR: dir,
      ...GIT_ENV,
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      GITHUB_REPOSITORY: "owner/repo",
      GITHUB_SERVER_URL: pathToFileURL(join(ROOT, "no-remote")).href,
      GITHUB_API_URL: "http://127.0.0.1:9",
      PCB_DIFF_OUT: reportDir,
      PCB_DIFF_ASSETS_BRANCH: "pcb-diff-assets",
      PCB_DIFF_IMAGE_FORMAT: "svg",
      ...env,
    },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const reportFile = join(reportDir, "report.json");
  return {
    code,
    stdout: stdout + stderr,
    outputs: parseOutputs(readFileSync(outputFile, "utf8")),
    summary: readFileSync(summaryFile, "utf8"),
    reportDir,
    report: existsSync(reportFile) ? JSON.parse(readFileSync(reportFile, "utf8")) : undefined,
  };
}

const range = (r: { baseSha: string; headSha: string }) => ({ PCB_DIFF_BASE: r.baseSha, PCB_DIFF_HEAD: r.headSha });
const filesIn = (dir: string) => (existsSync(dir) ? readdirSync(dir).sort() : []);

describe("PCB diff action, local revisions", () => {
  test("a modified board: outputs, report.json, summary and drawings", async () => {
    const r = repo("modified", { "hw/main.kicad_pcb": PCB_FROM }, { "hw/main.kicad_pcb": PCB_TO });
    const run = await runAction(r.work, range(r));
    expect(run.code).toBe(0);
    expect(run.outputs).toMatchObject({ "changed-boards": "1", boards: '["hw/main.kicad_pcb"]', "report-dir": run.reportDir, "comment-url": "" });
    expect(run.report).toMatchObject({ base: r.baseSha, head: r.headSha, boards: [{ path: "hw/main.kicad_pcb", status: "modified", hasDesignChange: true }] });
    expect(filesIn(join(run.reportDir, "hw-main"))).toEqual(expect.arrayContaining(["after.svg", "before.svg"]));
    expect(readFileSync(join(run.reportDir, "hw-main", "after.svg"), "utf8")).toContain("<svg");
    expect(run.summary.startsWith(COMMENT_MARKER)).toBe(true);
    expect(run.summary).toContain("**1 changed board**");
    expect(run.summary).toContain(run.report!.boards[0]!.headline);
    expect(run.summary).toBe(`${readFileSync(join(run.reportDir, "comment.md"), "utf8")}\n`);
    // Not a pull request: nothing is published, so the summary has no inline drawings.
    expect(run.summary).not.toContain("<img");
  }, 30_000);

  test("an added board is drawn once", async () => {
    const r = repo("added", {}, { "new.kicad_pcb": PCB_FROM });
    const run = await runAction(r.work, range(r));
    expect(run.code).toBe(0);
    expect(run.outputs["changed-boards"]).toBe("1");
    expect(run.report!.boards[0]).toMatchObject({ path: "new.kicad_pcb", status: "added" });
    expect(run.report!.boards[0]!.headline).toStartWith("New board · 2 parts");
    expect(filesIn(join(run.reportDir, "new"))).toEqual(["after.svg"]);
  }, 30_000);

  test("a removed board is reported without drawings", async () => {
    const r = repo("removed", { "old.kicad_pcb": PCB_FROM, "keep.kicad_pcb": PCB_PAD_GEOMETRY }, { "old.kicad_pcb": null });
    const run = await runAction(r.work, range(r));
    expect(run.code).toBe(0);
    expect(run.outputs).toMatchObject({ "changed-boards": "1", boards: '["old.kicad_pcb"]' });
    expect(run.report!.boards).toEqual([expect.objectContaining({ path: "old.kicad_pcb", status: "removed", headline: "Board removed" })]);
    expect(run.summary).toContain("Board removed");
    expect(existsSync(join(run.reportDir, "old"))).toBe(false);
  }, 30_000);

  test("a renamed and edited board is compared with its old path", async () => {
    const edited = PCB_FROM.replace('(property "Value" "10k"', '(property "Value" "22k"');
    const r = repo("renamed", { "hw/v1.kicad_pcb": PCB_FROM }, { "hw/v1.kicad_pcb": null, "hw/v2.kicad_pcb": edited });
    const run = await runAction(r.work, range(r));
    expect(run.code).toBe(0);
    expect(run.report!.boards).toEqual([expect.objectContaining({ path: "hw/v2.kicad_pcb", previousPath: "hw/v1.kicad_pcb", status: "renamed", hasDesignChange: true })]);
    expect(run.report!.boards[0]!.headline).toBe("1 part changed");
    expect(run.summary).toContain("### `hw/v2.kicad_pcb` (was `hw/v1.kicad_pcb`)");
  }, 30_000);

  test("a pure rename is listed with its old path but is not a design change", async () => {
    const r = repo("pure-rename", { "a.kicad_pcb": PCB_FROM }, { "a.kicad_pcb": null, "b.kicad_pcb": PCB_FROM });
    const run = await runAction(r.work, range(r));
    expect(run.code).toBe(0);
    expect(run.outputs).toMatchObject({ "changed-boards": "0", boards: "[]" });
    expect(run.summary).toContain("- `b.kicad_pcb` (renamed from `a.kicad_pcb`)");
  }, 30_000);

  test("no board changes", async () => {
    const r = repo("no-boards", { "hw/main.kicad_pcb": PCB_FROM }, { "README.md": "# boards, again\n" });
    const run = await runAction(r.work, range(r));
    expect(run.code).toBe(0);
    expect(run.outputs).toMatchObject({ "changed-boards": "0", boards: "[]" });
    expect(run.report!.boards).toEqual([]);
    expect(run.summary).toContain("No board files changed.");
  }, 30_000);

  test("a board whose text changed without a design change is only listed", async () => {
    const r = repo("format-only", { "hw/main.kicad_pcb": PCB_FROM }, { "hw/main.kicad_pcb": `${PCB_FROM}\n\n` });
    const run = await runAction(r.work, range(r));
    expect(run.code).toBe(0);
    expect(run.outputs["changed-boards"]).toBe("0");
    expect(run.summary).toContain("Files touched without design changes");
    expect(filesIn(run.reportDir)).not.toContain("hw-main");
  }, 30_000);

  test("path globs include and exclude boards", async () => {
    const r = repo(
      "globs",
      { "boards/a.kicad_pcb": PCB_FROM, "boards/legacy/b.kicad_pcb": PCB_FROM, "other/c.kicad_pcb": PCB_FROM, "docs/notes.txt": "x" },
      { "boards/a.kicad_pcb": PCB_TO, "boards/legacy/b.kicad_pcb": PCB_TO, "other/c.kicad_pcb": PCB_TO, "docs/notes.txt": "y" },
    );
    const included = await runAction(r.work, { ...range(r), PCB_DIFF_PATHS: "boards/**/*.kicad_pcb\n!boards/legacy/**" });
    expect(included.outputs["boards"]).toBe('["boards/a.kicad_pcb"]');

    const excludeOnly = await runAction(r.work, { ...range(r), PCB_DIFF_PATHS: "!other/**" });
    expect(JSON.parse(excludeOnly.outputs["boards"]!)).toEqual(["boards/a.kicad_pcb", "boards/legacy/b.kicad_pcb"]);

    const commaSeparated = await runAction(r.work, { ...range(r), PCB_DIFF_PATHS: "other/*.kicad_pcb, boards/legacy/*.kicad_pcb" });
    expect(JSON.parse(commaSeparated.outputs["boards"]!)).toEqual(["boards/legacy/b.kicad_pcb", "other/c.kicad_pcb"]);

    // A glob that matches non-board files never turns them into boards.
    const everything = await runAction(r.work, { ...range(r), PCB_DIFF_PATHS: "**" });
    expect(JSON.parse(everything.outputs["boards"]!)).toHaveLength(3);
  }, 30_000);

  test.skipIf(!HAS_RSVG)("png output converts every drawing with rsvg-convert", async () => {
    const r = repo("png", { "main.kicad_pcb": PCB_COPPER_FROM }, { "main.kicad_pcb": PCB_COPPER_TO });
    const run = await runAction(r.work, { ...range(r), PCB_DIFF_IMAGE_FORMAT: "png" });
    expect(run.code).toBe(0);
    const files = filesIn(join(run.reportDir, "main"));
    expect(files).toEqual(expect.arrayContaining(["after.png", "after.svg", "before.png", "before.svg"]));
    const png = readFileSync(join(run.reportDir, "main", "after.png"));
    expect([...png.subarray(1, 4)].map((c) => String.fromCharCode(c)).join("")).toBe("PNG");
  }, 30_000);

  test("png output falls back to svg when rsvg-convert is missing", async () => {
    const r = repo("png-missing", { "main.kicad_pcb": PCB_COPPER_FROM }, { "main.kicad_pcb": PCB_COPPER_TO });
    const run = await runAction(r.work, { ...range(r), PCB_DIFF_IMAGE_FORMAT: "png", PCB_DIFF_RSVG_CONVERT: join(ROOT, "no-such-rsvg-convert") });
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("rsvg-convert is not installed, publishing SVG drawings instead of PNG");
    expect(filesIn(join(run.reportDir, "main")).filter((f) => f.endsWith(".png"))).toEqual([]);
    expect(filesIn(join(run.reportDir, "main"))).toContain("after.svg");
  }, 30_000);

  test.skipIf(process.platform === "win32")("a drawing that fails to convert is kept as svg instead of failing the job", async () => {
    const fake = join(freshDir("fake-rsvg"), "rsvg-convert");
    writeFileSync(fake, '#!/bin/sh\n[ "$1" = "--version" ] && exit 0\necho "out of memory" >&2\nexit 1\n');
    chmodSync(fake, 0o755);
    const r = repo("png-broken", { "main.kicad_pcb": PCB_COPPER_FROM }, { "main.kicad_pcb": PCB_COPPER_TO });
    const run = await runAction(r.work, { ...range(r), PCB_DIFF_IMAGE_FORMAT: "png", PCB_DIFF_RSVG_CONVERT: fake });
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("could not be converted to PNG and are published as SVG");
    expect(run.outputs["changed-boards"]).toBe("1");
  }, 30_000);

  test("push events: a new branch has nothing to compare, a vanished previous commit is not an error", async () => {
    const r = repo("push", { "main.kicad_pcb": PCB_FROM }, { "main.kicad_pcb": PCB_TO });
    const eventFile = join(freshDir("push-event"), "event.json");
    writeFileSync(eventFile, JSON.stringify({ before: ZERO, after: r.headSha }));
    const created = await runAction(r.work, { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: eventFile });
    expect(created.code).toBe(0);
    expect(created.stdout).toContain("nothing to compare");
    expect(created.outputs).toMatchObject({ "changed-boards": "0", boards: "[]" });

    writeFileSync(eventFile, JSON.stringify({ before: "1".repeat(40), after: r.headSha }));
    const forced = await runAction(r.work, { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: eventFile });
    expect(forced.code).toBe(0);
    expect(forced.stdout).toContain("is no longer available");

    writeFileSync(eventFile, JSON.stringify({ before: r.baseSha, after: r.headSha }));
    const pushed = await runAction(r.work, { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: eventFile });
    expect(pushed.outputs["changed-boards"]).toBe("1");
    // Push runs keep drawings in the artifact; the assets branch is only for pull requests.
    expect(pushed.stdout).not.toContain("could not publish");
  }, 30_000);

  test("outside a git checkout it fails with a hint", async () => {
    const run = await runAction(freshDir("not-a-repo"), {});
    expect(run.code).toBe(1);
    expect(run.stdout).toContain("::error title=PCB diff::");
    expect(run.stdout).toContain("Run actions/checkout before this action");
  }, 30_000);

  test("an unknown revision fails the job", async () => {
    const r = repo("bad-rev", { "main.kicad_pcb": PCB_FROM }, { "main.kicad_pcb": PCB_TO });
    const run = await runAction(r.work, { PCB_DIFF_BASE: "does-not-exist", PCB_DIFF_HEAD: r.headSha });
    expect(run.code).toBe(1);
    expect(run.stdout).toContain("could not resolve or fetch revision does-not-exist");
  }, 30_000);
});

type MockComment = { id: number; body: string; html_url: string; user: { type: string } };

/** Minimal GitHub REST API: compare (merge base) and issue comments. */
function mockGithub(opts: { mergeBase: () => string; failWrites?: boolean }) {
  const comments: MockComment[] = [];
  const requests: { method: string; path: string; auth: string | null }[] = [];
  let nextId = 100;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      requests.push({ method: request.method, path: url.pathname + url.search, auth: request.headers.get("authorization") });
      const json = (body: unknown, status = 200) => Response.json(body, { status });
      if (opts.failWrites && request.method !== "GET") return json({ message: "Resource not accessible by integration" }, 403);
      if (request.method === "GET" && url.pathname.startsWith("/repos/owner/repo/compare/")) {
        return json({ merge_base_commit: { sha: opts.mergeBase() } });
      }
      const list = /^\/repos\/owner\/repo\/issues\/(\d+)\/comments$/.exec(url.pathname);
      if (list && request.method === "GET") return json(comments);
      if (list && request.method === "POST") {
        const { body } = (await request.json()) as { body: string };
        const comment = { id: nextId++, body, html_url: `https://github.example/owner/repo/pull/${list[1]}#issuecomment-${nextId}`, user: { type: "Bot" } };
        comments.push(comment);
        return json(comment, 201);
      }
      const one = /^\/repos\/owner\/repo\/issues\/comments\/(\d+)$/.exec(url.pathname);
      if (one && request.method === "PATCH") {
        const comment = comments.find((c) => c.id === Number(one[1]));
        if (!comment) return json({ message: "Not Found" }, 404);
        comment.body = ((await request.json()) as { body: string }).body;
        return json(comment);
      }
      return json({ message: "Not Found" }, 404);
    },
  });
  return { comments, requests, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/**
 * A "GitHub" repository: a bare repository at `<server>/owner/repo.git`, a developer repository that
 * pushes `main` and a `feature` branch, and a shallow CI checkout of the pull request head.
 */
function githubRepo(name: string) {
  const server = freshDir(`${name}-server`);
  const bare = join(server, "owner", "repo.git");
  mkdirSync(bare, { recursive: true });
  git(bare, ["init", "-q", "--bare"]);
  // github.com serves any commit reachable from a ref, which is what the action fetches.
  git(bare, ["config", "uploadpack.allowReachableSHA1InWant", "true"]);
  const dev = freshDir(`${name}-dev`);
  git(dev, ["init", "-q"]);
  git(dev, ["remote", "add", "origin", bare]);
  return { server, bare, dev, serverUrl: pathToFileURL(server).href };
}

function prEvent(dir: string, pr: { number: number; base: string; head: string; headRepo?: string }): string {
  const file = join(dir, "event.json");
  writeFileSync(file, JSON.stringify({
    pull_request: {
      number: pr.number,
      base: { sha: pr.base, repo: { full_name: "owner/repo" } },
      head: { sha: pr.head, repo: { full_name: pr.headRepo ?? "owner/repo" } },
    },
  }));
  return file;
}

const assetsTip = (bare: string) => spawnSync("git", ["rev-parse", "--verify", "--quiet", "refs/heads/pcb-diff-assets"], { cwd: bare, encoding: "utf8" }).stdout.trim();

describe("PCB diff action, pull requests against a local GitHub", () => {
  test("publishes drawings to the assets branch and keeps one sticky comment", async () => {
    const gh = githubRepo("pr");
    const mainSha = commit(gh.dev, { "hw/main.kicad_pcb": PCB_FROM, "hw/old.kicad_pcb": PCB_PAD_GEOMETRY }, "base");
    git(gh.dev, ["push", "-q", "origin", "main"]);
    git(gh.dev, ["checkout", "-q", "-b", "feature"]);
    const head1 = commit(gh.dev, { "hw/main.kicad_pcb": PCB_TO, "hw/added.kicad_pcb": PCB_MANY_TRACKS, "hw/old.kicad_pcb": null }, "feature 1");
    // The base branch moves on after the fork point: the report must not show that as a change.
    git(gh.dev, ["checkout", "-q", "main"]);
    const mainTip = commit(gh.dev, { "late.kicad_pcb": PCB_COPPER_FROM }, "unrelated board on main");
    git(gh.dev, ["push", "-q", "origin", "main", "feature"]);

    // actions/checkout's default: one commit deep. The merge base must be fetched by the action.
    const ci = join(freshDir("pr-ci"), "checkout");
    git(ROOT, ["clone", "-q", "--depth=1", "--branch", "feature", pathToFileURL(gh.bare).href, ci]);
    expect(spawnSync("git", ["cat-file", "-e", `${mainSha}^{commit}`], { cwd: ci }).status).not.toBe(0);

    const api = mockGithub({ mergeBase: () => mainSha });
    try {
      const env = (event: string) => ({
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: event,
        GITHUB_SERVER_URL: gh.serverUrl,
        GITHUB_API_URL: api.url,
        GITHUB_RUN_ID: "42",
        PCB_DIFF_TOKEN: "test-token",
      });
      const first = await runAction(ci, env(prEvent(freshDir("pr-event-1"), { number: 7, base: mainTip, head: head1 })));
      expect(first.code).toBe(0);
      expect(first.stdout).not.toContain("::warning");
      expect(first.report).toMatchObject({ base: mainSha, head: head1 });
      expect(first.report!.boards.map((b) => `${b.status} ${b.path}`).sort()).toEqual([
        "added hw/added.kicad_pcb",
        "modified hw/main.kicad_pcb",
        "removed hw/old.kicad_pcb",
      ]);
      expect(api.requests.some((r) => r.method === "GET" && r.path.startsWith(`/repos/owner/repo/compare/${mainTip}...${head1}`))).toBe(true);
      expect(api.requests.every((r) => r.auth === "Bearer test-token")).toBe(true);

      // Drawings committed under pr-7/ on the assets branch, linked from the comment by commit.
      const asset1 = assetsTip(gh.bare);
      expect(asset1).toMatch(/^[0-9a-f]{40}$/);
      expect(git(gh.bare, ["ls-tree", "-r", "--name-only", asset1]).split("\n").sort()).toEqual([
        "pr-7/hw-added/after.svg",
        "pr-7/hw-main/after.svg",
        "pr-7/hw-main/before.svg",
      ]);
      expect(api.comments).toHaveLength(1);
      const comment = api.comments[0]!;
      expect(comment.body.startsWith(COMMENT_MARKER)).toBe(true);
      expect(comment.body).toContain(`<img src="${gh.serverUrl}/owner/repo/blob/${asset1}/pr-7/hw-main/before.svg?raw=true"`);
      expect(comment.body).toContain("**3 changed boards**");
      expect(first.outputs["comment-url"]).toBe(comment.html_url);
      // The checkout itself is untouched: no new files, index or HEAD changes.
      expect(git(ci, ["status", "--porcelain"])).toBe("");
      expect(git(ci, ["rev-parse", "HEAD"])).toBe(head1);

      // A second push to the pull request: the same comment is edited, not duplicated.
      git(gh.dev, ["checkout", "-q", "feature"]);
      const head2 = commit(gh.dev, { "hw/added.kicad_pcb": null }, "feature 2");
      git(gh.dev, ["push", "-q", "origin", "feature"]);
      git(ci, ["fetch", "-q", "--depth=1", "origin", "feature"]);
      git(ci, ["checkout", "-q", "--detach", head2]);
      const second = await runAction(ci, env(prEvent(freshDir("pr-event-2"), { number: 7, base: mainTip, head: head2 })));
      expect(second.code).toBe(0);
      expect(api.comments).toHaveLength(1);
      expect(api.requests.filter((r) => r.method === "POST")).toHaveLength(1);
      expect(api.requests.filter((r) => r.method === "PATCH")).toHaveLength(1);
      expect(api.comments[0]!.body).toContain("**2 changed boards**");
      expect(api.comments[0]!.body).not.toContain("hw/added.kicad_pcb");
      const asset2 = assetsTip(gh.bare);
      expect(asset2).not.toBe(asset1);
      expect(git(gh.bare, ["rev-parse", `${asset2}^`])).toBe(asset1);
      // The pull request's folder is replaced, so the dropped board's drawing is gone.
      expect(git(gh.bare, ["ls-tree", "-r", "--name-only", asset2]).split("\n").sort()).toEqual(["pr-7/hw-main/after.svg", "pr-7/hw-main/before.svg"]);
      expect(api.comments[0]!.body).toContain(`/blob/${asset2}/`);

      // A re-run with identical drawings reuses the assets commit.
      const third = await runAction(ci, env(prEvent(freshDir("pr-event-3"), { number: 7, base: mainTip, head: head2 })));
      expect(third.code).toBe(0);
      expect(assetsTip(gh.bare)).toBe(asset2);
      expect(api.comments).toHaveLength(1);

      // A later push without board changes refreshes the existing comment instead of leaving it stale.
      const head3 = commit(gh.dev, { "hw/main.kicad_pcb": PCB_FROM, "hw/old.kicad_pcb": PCB_PAD_GEOMETRY }, "revert");
      git(gh.dev, ["push", "-q", "origin", "feature"]);
      git(ci, ["fetch", "-q", "--depth=1", "origin", "feature"]);
      git(ci, ["checkout", "-q", "--detach", head3]);
      const fourth = await runAction(ci, env(prEvent(freshDir("pr-event-4"), { number: 7, base: mainTip, head: head3 })));
      expect(fourth.outputs["changed-boards"]).toBe("0");
      expect(api.comments).toHaveLength(1);
      expect(api.comments[0]!.body).toContain("No board files changed.");
    } finally {
      api.stop();
    }
  }, 60_000);

  test("does not create a comment when a pull request has no board changes", async () => {
    const gh = githubRepo("pr-quiet");
    const base = commit(gh.dev, { "hw/main.kicad_pcb": PCB_FROM }, "base");
    const head = commit(gh.dev, { "README.md": "docs only\n" }, "docs");
    git(gh.dev, ["push", "-q", "origin", "main"]);
    const api = mockGithub({ mergeBase: () => base });
    try {
      const run = await runAction(gh.dev, {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: prEvent(freshDir("quiet-event"), { number: 3, base, head }),
        GITHUB_SERVER_URL: gh.serverUrl,
        GITHUB_API_URL: api.url,
      });
      expect(run.code).toBe(0);
      expect(api.comments).toHaveLength(0);
      expect(assetsTip(gh.bare)).toBe("");
    } finally {
      api.stop();
    }
  }, 30_000);

  test("fork pull requests skip the push and the comment and keep the report in the summary", async () => {
    const gh = githubRepo("fork");
    const base = commit(gh.dev, { "hw/main.kicad_pcb": PCB_FROM }, "base");
    const head = commit(gh.dev, { "hw/main.kicad_pcb": PCB_TO }, "fork change");
    git(gh.dev, ["push", "-q", "origin", "main"]);
    const api = mockGithub({ mergeBase: () => base });
    try {
      const run = await runAction(gh.dev, {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: prEvent(freshDir("fork-event"), { number: 9, base, head, headRepo: "someone/repo" }),
        GITHUB_SERVER_URL: gh.serverUrl,
        GITHUB_API_URL: api.url,
        GITHUB_RUN_ID: "99",
      });
      expect(run.code).toBe(0);
      expect(run.stdout).toContain("pull request from a fork");
      expect(api.requests.filter((r) => r.method !== "GET")).toEqual([]);
      expect(assetsTip(gh.bare)).toBe("");
      expect(run.outputs["changed-boards"]).toBe("1");
      expect(run.summary).toContain("download them from the [workflow run](");
      expect(run.summary).toContain("/owner/repo/actions/runs/99");
    } finally {
      api.stop();
    }
  }, 30_000);

  test("a read-only token warns instead of failing", async () => {
    const gh = githubRepo("readonly");
    const base = commit(gh.dev, { "hw/main.kicad_pcb": PCB_FROM }, "base");
    const head = commit(gh.dev, { "hw/main.kicad_pcb": PCB_TO }, "change");
    git(gh.dev, ["push", "-q", "origin", "main"]);
    const api = mockGithub({ mergeBase: () => base, failWrites: true });
    try {
      const run = await runAction(gh.dev, {
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_EVENT_PATH: prEvent(freshDir("readonly-event"), { number: 5, base, head }),
        GITHUB_SERVER_URL: gh.serverUrl,
        GITHUB_API_URL: api.url,
        PCB_DIFF_ASSETS_BRANCH: "",
      });
      expect(run.code).toBe(0);
      expect(run.stdout).toContain('::warning title=PCB diff::could not write the pull request comment');
      expect(run.stdout).toContain('"pull-requests: write"');
      expect(run.outputs["comment-url"]).toBe("");
      expect(run.summary).toContain("**1 changed board**");
    } finally {
      api.stop();
    }
  }, 30_000);
});
