import { guard } from "./regression-guard";

const usage =
  "bun packages/board-diff/src/regression-cli.ts --before DIR --after DIR --baseline SHA256 [--allow-ref REF]... [--allow-net NET]... [--json]";
const args = process.argv.slice(2);
const json = args.includes("--json");

async function run() {
  if (args.length === 1 && args[0] === "--help") return console.log(usage);
  const single = new Map<string, string>();
  const refs: string[] = [],
    nets: string[] = [];
  while (args.length) {
    const key = args.shift()!;
    if (key === "--json") continue;
    const value = args.shift();
    if (!value?.trim() || value.startsWith("--")) throw new Error(usage);
    if (key === "--allow-ref") refs.push(value);
    else if (key === "--allow-net") nets.push(value);
    else if (["--before", "--after", "--baseline"].includes(key) && !single.has(key))
      single.set(key, value);
    else throw new Error(usage);
  }
  const before = single.get("--before"),
    after = single.get("--after"),
    baseline = single.get("--baseline");
  if (!before || !after || !baseline || !/^[0-9a-f]{64}$/.test(baseline)) throw new Error(usage);
  const report = await guard(before, after, { baseline, refs, nets });
  console.log(
    json
      ? JSON.stringify(report)
      : [
          report.status.toUpperCase(),
          "Before " + report.before.revisionId,
          "After  " + report.after.revisionId,
          report.coverage,
          ...report.changes.map(
            (c) => (c.allowed ? "allowed " : "outside scope ") + c.kind + " | " + c.detail,
          ),
          ...report.unverified,
        ].join("\n"),
  );
  process.exitCode = report.status === "pass" ? 0 : report.status === "fail" ? 1 : 2;
}

run().catch((error) => {
  const message = String(error);
  console.log(
    json
      ? JSON.stringify({ status: "unverified", unverified: [message] })
      : "UNVERIFIED\n" + message,
  );
  process.exitCode = 2;
});
