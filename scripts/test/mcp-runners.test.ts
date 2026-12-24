import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const nas = ["self-hosted", "Linux", "X64", "tf-nas-ephemeral", "fabdesk"];
const mac = ["self-hosted", "macOS", "ARM64", "mac-mini"];

function jobs(name: string) {
  return Bun.YAML.parse(readFileSync(`.github/workflows/${name}.yml`, "utf8")).jobs;
}

test("native MCP runs on the NAS and Mac mini for trusted revisions only", () => {
  const native = jobs("mcp-native");
  expect(Object.keys(native)).toEqual(["smoke"]);
  expect(native.smoke.if).toBe("github.event_name == 'workflow_dispatch' || github.event.pull_request.head.repo.full_name == github.repository");
  expect(native.smoke["runs-on"]).toBe("${{ matrix.runner }}");
  expect(native.smoke.strategy.matrix).toEqual({ include: [
    { target: "darwin-arm64", runner: mac },
    { target: "linux-x64", runner: nas },
  ] });
});

test("only Desktop publishes installers", () => {
  const steps = jobs("mcp-native").smoke.steps;
  expect(steps.some((step: {uses?: string}) => step.uses?.includes("upload-artifact"))).toBe(false);
  const workflow = readFileSync(".github/workflows/release.yml", "utf8");
  expect(workflow).toContain("artifacts/install.sh artifacts/install.ps1 --clobber");
});
