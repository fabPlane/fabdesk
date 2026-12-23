import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const nas = ["self-hosted", "Linux", "X64", "tf-nas-ephemeral", "fabdesk"];
const mac = ["self-hosted", "macOS", "ARM64", "mac-mini"];

function jobs(name: string) {
  return Bun.YAML.parse(readFileSync(`.github/workflows/${name}.yml`, "utf8")).jobs;
}

test("native MCP design uses private runners only for trusted revisions", () => {
  const native = jobs("mcp-native");
  expect(Object.keys(native)).toEqual(["smoke", "discovery"]);
  expect(native.smoke.if).toBe("github.event_name == 'workflow_dispatch' || github.event.pull_request.head.repo.full_name == github.repository");
  expect(native.smoke["runs-on"]).toBe("${{ matrix.runner }}");
  expect(native.smoke.strategy.matrix).toEqual({ include: [
    { target: "darwin-arm64", runner: mac },
    { target: "linux-x64", runner: nas },
  ] });
});

test("clean-profile discovery uses hosted Windows and Blacksmith macOS runners", () => {
  const { discovery } = jobs("mcp-native");
  expect(discovery["runs-on"]).toBe("${{ matrix.os }}");
  expect(discovery.strategy.matrix).toEqual({ os: ["windows-2025", "blacksmith-6vcpu-macos-15"] });
});

test("npm preparation and publishing use only the NAS", () => {
  const npm = jobs("mcp-npm");
  expect(Object.keys(npm)).toEqual(["prepare", "publish"]);
  for (const name of Object.keys(npm)) expect(npm[name]["runs-on"]).toEqual(nas);
});
