/** Check the developer-only workflow cannot accidentally enter distribution paths. */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";

const source = readFileSync(".github/workflows/fast-macos-iteration.yml", "utf8");
const workflow = Bun.YAML.parse(source) as {
  permissions: Record<string, string>;
  jobs: Record<string, { "runs-on": string; if: string; env: Record<string, string>; steps: { name?: string; run?: string; uses?: string; with?: Record<string, unknown> }[] }>;
};
assert.deepEqual(workflow.permissions, { contents: "read" });
assert.deepEqual(Object.keys(workflow.jobs), ["build"]);
const job = workflow.jobs.build!;
assert.equal(job["runs-on"], "macos-15");
assert.match(job.if, /github.event.pull_request.head.repo.full_name == github.repository/);
assert.equal(job.env.FABDESK_CHANNEL, "internal");
assert.equal(job.env.CSC_IDENTITY_AUTO_DISCOVERY, "false");
assert(!source.includes("secrets."), "the developer workflow must not load repository secrets");
assert(!/gh release (?:create|edit|upload)|gh workflow run|repository_dispatch|pull_request_target|environment:/.test(source));
assert(source.includes("--config.mac.identity=-"));
assert(source.includes("--config.mac.notarize=false"));
assert(source.includes("--dir --publish never"));
assert(source.includes("Signature=adhoc"));
assert(source.includes("scripts/verify-installers.ts iteration-out --target bun-darwin-arm64"));
const upload = job.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
assert(upload);
assert.equal(upload.with?.["compression-level"], 0);
assert.equal(upload.with?.["retention-days"], 3);
assert.equal(job.steps.at(-1), upload);
console.log("PASS developer-only scope, ad-hoc identity, validation and non-release artifact");
