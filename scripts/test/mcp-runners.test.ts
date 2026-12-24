import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const nas = ["self-hosted", "Linux", "X64", "tf-nas-ephemeral", "fabdesk"];
const mac = "${{ fromJSON(needs.select-macos.outputs.runner) }}";

function jobs(name: string) {
  return Bun.YAML.parse(readFileSync(`.github/workflows/${name}.yml`, "utf8")).jobs;
}

test("trusted MCP builds share the Desktop Mac reservation and hosted fallback", () => {
  const native = jobs("mcp-native");
  expect(native["select-macos"].uses).toBe("./.github/workflows/select-macos-runner.yml");
  expect(native["select-macos"].if).toBe(native.smoke.if);
  expect(native.smoke.needs).toBe("select-macos");
  expect(native["release-macos"].uses).toBe("./.github/workflows/release-macos-runner.yml");
  expect(native["release-macos"].needs).toEqual(["select-macos", "smoke"]);
  expect(native["release-macos"].with.lease).toBe("${{ needs.select-macos.outputs.lease }}");
  expect(native["release-macos"].if).toContain("always()");
  expect(native.smoke.if).toBe(
    "github.event_name == 'workflow_dispatch' || github.event.pull_request.head.repo.full_name == github.repository",
  );
  expect(native.smoke["runs-on"]).toBe("${{ matrix.runner }}");
  expect(native.smoke.strategy.matrix).toEqual({
    include: [
      { target: "darwin-arm64", runner: mac },
      { target: "linux-x64", runner: nas },
    ],
  });
});

test("only Desktop publishes installers", () => {
  const steps = jobs("mcp-native").smoke.steps;
  expect(steps.some((step: { uses?: string }) => step.uses?.includes("upload-artifact"))).toBe(
    false,
  );
  const workflow = readFileSync(".github/workflows/release.yml", "utf8");
  expect(workflow).toContain("render.ts --local release-out");
  expect(workflow).toContain("artifacts/install.sh artifacts/install.ps1 --clobber");
});
