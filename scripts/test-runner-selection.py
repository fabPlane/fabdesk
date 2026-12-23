"""Prevent hosted Linux fallbacks and private runner use by fork PR code."""
from pathlib import Path
import re

WORKFLOWS = Path(__file__).resolve().parents[1] / ".github/workflows"
NAS = "self-hosted, Linux, X64, tf-nas-ephemeral, fabdesk"
HOSTED = re.compile(r"(?<![\w-])(?:ubuntu|windows|macos)-(?:latest|\d+(?:\.\d+)?)(?!\w)")
TRUSTED = "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository"


def main():
    for path in sorted(WORKFLOWS.glob("*.y*ml")):
        text = "\n".join(line for line in path.read_text().splitlines()
                         if not line.lstrip().startswith("#"))
        assert not HOSTED.search(text), f"{path.name}: GitHub-hosted runner"
        assert not re.search(r"blacksmith-[\w-]*ubuntu", text), path.name
        for forbidden in ("NAS_RUNNER_", "LINUX_RUNNER", "select-linux-runner"):
            assert forbidden not in text, (path.name, forbidden)
        for job in re.split(r"^  [\w-]+:\s*$", text.split("\njobs:\n", 1)[1], flags=re.M):
            if "tf-nas-ephemeral" not in job:
                continue
            assert NAS.replace(" ", "") in job.replace('"', '').replace(" ", ""), path.name
            if "\n  pull_request:" in text:
                if "    if: github.event_name == 'workflow_dispatch'\n" in job:
                    continue
                if "matrix.name" in job or "matrix.target" in job:
                    assert '["self-hosted","macOS","ARM64","mac-mini"]' in job, path.name
                    job = job.replace("darwin-arm64", "macos-arm64")
                    assert "github.event.pull_request.head.repo.full_name != github.repository" in job
                    assert """&& '["macos-arm64","windows-x64"]' || '["linux-x64","macos-arm64","windows-x64"]'""" in job
                else:
                    assert "if: " + TRUSTED in job, path.name
        print("PASS", path.name)


if __name__ == "__main__":
    main()
