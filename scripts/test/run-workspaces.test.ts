import { expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { jobsFor, runJobs, workspaces } from "../run-workspaces";

const root = resolve(import.meta.dir, "../..");
const scriptsOf = (dir: string) =>
  (
    JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    }
  ).scripts;

for (const mode of ["test", "typecheck"] as const)
  test(`every workspace with a ${mode} script is run in full`, () => {
    const jobs = jobsFor(mode);
    for (const dir of workspaces()) {
      if (!scriptsOf(dir)?.[mode]) continue;
      const shards = jobs
        .filter((job) => job.cwd === join(root, dir))
        .map((job) => job.cmd.slice(3).join(" "));
      const whole = shards.length === 1 && shards[0] === "";
      const split = shards.map((_, i) => `--shard=${i + 1}/${shards.length}`);
      expect({ dir, shards }).toEqual({ dir, shards: whole ? [""] : split });
    }
  });

test("the workspace list matches the root package.json", () => {
  const listed = (
    JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { workspaces: string[] }
  ).workspaces;
  const apps = listed.filter((entry) => entry.startsWith("apps/"));
  expect(workspaces().filter((dir) => dir.startsWith("apps/"))).toEqual(apps);
  expect(listed).toContain("packages/*");
  for (const dir of workspaces()) expect(existsSync(join(root, dir, "package.json"))).toBe(true);
});

test("a failing job is reported with its failures, and the others still run", async () => {
  const write = spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    const job = (name: string, script: string) => ({
      name,
      cwd: root,
      cmd: [process.execPath, "-e", script],
    });
    const failed = await runJobs(
      [
        job("bad", "console.error('(fail) one [1ms]'); process.exit(1)"),
        job("good", "0"),
        job("worse", "process.exit(3)"),
      ],
      1,
    );
    expect(failed).toEqual([
      { name: "bad", lines: ["(fail) one [1ms]"] },
      { name: "worse", lines: [] },
    ]);
    expect(write).toHaveBeenCalledTimes(3);
  } finally {
    write.mockRestore();
  }
});

test("a process count that would run nothing is refused", () => {
  for (const jobs of ["-1", "0", "0.5", "many"]) {
    const { exitCode } = Bun.spawnSync(
      [process.execPath, join(root, "scripts/run-workspaces.ts"), "typecheck"],
      { env: { ...process.env, FABDESK_JOBS: jobs }, stdout: "ignore", stderr: "ignore" },
    );
    expect({ jobs, exitCode }).toEqual({ jobs, exitCode: 2 });
  }
});
