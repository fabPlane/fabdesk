/**
 * Run every workspace's `test` or `typecheck` script at the same time, a few processes at once.
 *
 * `bun run --filter` starts a workspace only after the workspaces it depends on have finished, so the slowest suites
 * (kicad, board-workflow, tools, core) ran one after another although no suite uses another's output. Here they share
 * one pool, slowest first, and the slowest suites are split with `bun test --shard`. Each shard is an ordinary
 * `bun test` process, so files share a process as they do in a plain `bun test`, and no file is run twice or left out.
 *
 *   bun scripts/run-workspaces.ts test|typecheck
 *
 * FABDESK_JOBS sets how many processes run at once (default: the CPU count, at most 4).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";

export type Job = { name: string; cwd: string; cmd: string[] };
type Mode = "test" | "typecheck";

const ROOT = resolve(import.meta.dir, "..");
/** apps/mobile is not a root workspace and has its own checks. */
const APPS = ["apps/core", "apps/desktop", "apps/relay"];
/** How many processes to split a suite into, for the suites that would otherwise be the last to finish. */
const SHARDS: Record<string, number> = {
  "apps/core": 6,
  "packages/tools": 4,
  "packages/board-workflow": 2,
};
/** Started first, in this order, so that a slow job is not left to run alone at the end. */
const SLOWEST: Record<Mode, string[]> = {
  test: [
    "apps/core",
    "packages/board-workflow",
    "packages/tools",
    "packages/agents",
    "apps/desktop",
  ],
  typecheck: ["apps/desktop", "apps/core", "packages/tools", "packages/ui"],
};

export function workspaces(root = ROOT): string[] {
  const packages = readdirSync(join(root, "packages"))
    .map((name) => `packages/${name}`)
    .filter((dir) => existsSync(join(root, dir, "package.json")))
    .sort();
  return [...APPS, ...packages];
}

export function jobsFor(mode: Mode, root = ROOT): Job[] {
  const rank = (dir: string) => {
    const at = SLOWEST[mode].indexOf(dir);
    return at < 0 ? SLOWEST[mode].length : at;
  };
  const jobs = workspaces(root)
    .sort((a, b) => rank(a) - rank(b))
    .flatMap((dir): Job[] => {
      const { scripts } = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as {
        scripts?: Record<string, string>;
      };
      if (!scripts?.[mode]) return [];
      const cwd = join(root, dir);
      const shards = mode === "test" ? (SHARDS[dir] ?? 1) : 1;
      if (shards === 1) return [{ name: dir, cwd, cmd: ["bun", "run", mode] }];
      return Array.from({ length: shards }, (_, i) => ({
        name: `${dir} ${i + 1}/${shards}`,
        cwd,
        cmd: ["bun", "run", mode, `--shard=${i + 1}/${shards}`],
      }));
    });
  // Not a workspace. It takes longer than most suites, so it goes in with the slow ones, not last.
  if (mode === "test")
    jobs.unshift({ name: "scripts/test", cwd: root, cmd: ["bun", "test", "./scripts/test"] });
  return jobs;
}

type Child = ReturnType<typeof Bun.spawn>;
const running = new Set<Child>();

/** Runs every job and prints its output when it ends. Returns the jobs that failed, each with its `(fail)` lines. */
export async function runJobs(
  jobs: Job[],
  limit: number,
): Promise<{ name: string; lines: string[] }[]> {
  const queue = [...jobs];
  const failed: { name: string; lines: string[] }[] = [];
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const started = performance.now();
      const child = Bun.spawn(job.cmd, {
        cwd: job.cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      running.add(child);
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      running.delete(child);
      const output = `${out}${err}`;
      if (code !== 0)
        failed.push({
          name: job.name,
          lines: output.split("\n").filter((line) => line.startsWith("(fail)")),
        });
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      // One write, so that jobs ending together do not mix their output.
      process.stdout.write(
        `${output}${code === 0 ? "ok" : `FAILED (exit ${code})`}  ${job.name}  ${seconds}s\n`,
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
  return failed;
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode !== "test" && mode !== "typecheck") {
    console.error("usage: bun scripts/run-workspaces.ts test|typecheck");
    process.exit(2);
  }
  const limit = Number(process.env["FABDESK_JOBS"] || Math.min(availableParallelism(), 4));
  // Zero workers would run nothing and still pass.
  if (!Number.isInteger(limit) || limit < 1) {
    console.error("FABDESK_JOBS must be a whole number, 1 or more");
    process.exit(2);
  }
  for (const sig of ["SIGINT", "SIGTERM"] as const)
    process.on(sig, () => {
      for (const child of running) child.kill(sig);
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  const started = performance.now();
  // The vendored clients' declarations, which the workspaces' own checks read.
  const types: Job[] = ["fp-pcb:types", "fab-cad:types"].map((name) => ({
    name,
    cwd: ROOT,
    cmd: ["bun", "run", name],
  }));
  const failed = mode === "typecheck" ? await runJobs(types, limit) : [];
  const jobs = jobsFor(mode);
  if (!failed.length) failed.push(...(await runJobs(jobs, limit)));
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  console.log(
    `\n${mode}: ${jobs.length} jobs, ${limit} at once on ${availableParallelism()} CPUs, ${seconds}s`,
  );
  if (failed.length) {
    for (const { name, lines } of failed) console.error([`Failed: ${name}`, ...lines].join("\n  "));
    process.exitCode = 1;
  }
}
