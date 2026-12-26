"""Exercise the workflow's actual shell with controlled clock and runner signals."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import textwrap


ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/select-linux-runner.yml"
NOW = 1790909000
NAS = ["self-hosted", "Linux", "X64", "tf-nas-ephemeral", "fabdesk"]
FALLBACK = "blacksmith-4vcpu-ubuntu-2404"


WORKFLOW_TEXT = WORKFLOW.read_text()
SHELL = textwrap.dedent(WORKFLOW_TEXT.split("        run: |\n", 1)[1])
REPO = "fabPlane/fabdesk"
STUBS = r"""
date() {
  if [[ -e "$CALLS" ]]; then echo "$END"; else echo "$START"; fi
}
curl() {
  printf '%s\n' "$@" >> "$CALLS"
  printf '%s\n%s' "$BODY" "$STATUS"
  return "$EXIT_CODE"
}
"""


def check(name, expected=NAS, overflow=False, *, age=28, queued_age=21, elapsed=0,
          calls=1, metadata=None, body=None, status=200, code=0, **signals):
    run = dict(id=257, run_attempt=1, repository=dict(full_name=REPO.lower()),
               event="pull_request", created_at=time.strftime(
                   "%Y-%m-%dT%H:%M:%SZ", time.gmtime(NOW - queued_age)))
    run.update(metadata or {})
    with tempfile.TemporaryDirectory() as tmp:
        output = Path(tmp) / "output"
        log = Path(tmp) / "calls"
        env = dict(
            PATH=os.environ["PATH"], GITHUB_OUTPUT=str(output), CALLS=str(log),
            START=str(NOW), END=str(NOW + elapsed), STATUS=str(status), EXIT_CODE=str(code),
            BODY=json.dumps(run) if body is None else body,
            GITHUB_RUN_ID="257", GITHUB_RUN_ATTEMPT="1", GITHUB_REPOSITORY=REPO,
            GITHUB_EVENT_NAME="pull_request", FORK_PR="false", BLACKSMITH_RUNNER=FALLBACK,
            ALLOW_OVERFLOW="true", ELIGIBLE_EVENT="true",
            HYPER_MS_LIN_IDLE_HEARTBEAT=str(NOW - age),
        )
        env.update(signals)
        subprocess.run(["bash", "-c", STUBS + SHELL], env=env, capture_output=True, check=True)
        args = log.read_text().splitlines() if log.exists() else []
        assert args == calls * [
            "-q", "-fsS", "--connect-timeout", "2", "--max-time", "5",
            "--write-out", r"\n%{http_code}",
            "https://api.github.com/repos/fabPlane/fabdesk/actions/runs/" + env["GITHUB_RUN_ID"],
        ], (name, args)
        lines = output.read_text().splitlines()
        assert len(lines) == 2, (name, lines)
        values = dict(line.split("=", 1) for line in lines)
        assert json.loads(values["runner"]) == expected, (name, values, expected)
        assert values["overflow"] == str(overflow).lower(), (name, values, overflow)
    print(f"PASS: {name}")


def snapshots():
    check("#257 queued at +7s", overflow=True, age=28, queued_age=21)
    check("#265 queued at +6s", overflow=True, age=26, queued_age=20,
          GITHUB_RUN_ID="265", metadata={"id": 265})
    check("separate run with first response", GITHUB_RUN_ID="265")
    check("main push", overflow=True, GITHUB_EVENT_NAME="push", metadata={"event": "push"})
    check("fresh boundary even on rerun", overflow=True, age=20, calls=0, GITHUB_RUN_ATTEMPT="2")
    check("queue boundary", overflow=True, age=21, queued_age=1)
    check("queue too late", age=21, queued_age=0)
    check("heartbeat after creation", queued_age=29)
    check("future creation", age=21, queued_age=-1, elapsed=2)
    check("future heartbeat", age=-1, calls=0)
    check("invalid heartbeat", HYPER_MS_LIN_IDLE_HEARTBEAT="junk", calls=0)
    check("missing heartbeat", HYPER_MS_LIN_IDLE_HEARTBEAT="", calls=0)
    check("clock moved backwards", elapsed=-1)
    check("both decision limits inclusive", overflow=True, age=38, queued_age=28, elapsed=2)
    check("request crosses absolute limit", age=40, elapsed=1)
    check("request crosses creation limit", age=35, queued_age=30, elapsed=1)
    check("too old", age=41, calls=0)
    for number in (260, 261, 262):
        check(f"#{number} explicit zero", calls=0, GITHUB_RUN_ID=str(number),
              HYPER_MS_LIN_IDLE_HEARTBEAT="0")
    for field, value in [
        ("GITHUB_RUN_ID", ""), ("GITHUB_RUN_ID", "0"), ("GITHUB_RUN_ID", "1/2"),
        ("GITHUB_RUN_ATTEMPT", "2"), ("GITHUB_RUN_ATTEMPT", ""),
        ("GITHUB_REPOSITORY", "other/fabdesk"), ("GITHUB_EVENT_NAME", "workflow_run"),
        ("ALLOW_OVERFLOW", "false"), ("ELIGIBLE_EVENT", "false"),
        ("NAS_RUNNER_HEARTBEAT", str(NOW - 20)),
    ]:
        check(f"skip {field}={value}", calls=0, **{field: value})
    check("fork", "ubuntu-latest", calls=0, FORK_PR="true")
    check("forced", FALLBACK, calls=0, FORCE_BLACKSMITH_LINUX="yes")
    check("Blacksmith", FALLBACK, calls=0, LINUX_RUNNER="blacksmith")
    check("hosted", "ubuntu-latest", calls=0, LINUX_RUNNER="github-hosted")
    for field, value in [
        ("id", "257"), ("id", 257.0), ("run_attempt", True), ("run_attempt", 2),
        ("repository", {"full_name": "fabPlane/fabdesk-extra"}), ("event", "push"),
        ("created_at", None), ("created_at", "2026-02-30T00:00:00Z"), ("created_at", "junk"),
    ]:
        check(f"reject {field}={value}", metadata={field: value})
    check("missing timestamp", body='{"id":257,"run_attempt":1,"event":"pull_request",'
          '"repository":{"full_name":"fabPlane/fabdesk"}}')
    check("malformed JSON", body="{")
    check("redirect", status=302)
    check("rate limited", status=429, code=22)
    check("offline", code=6, body="")
    check("timeout despite valid body", code=28, elapsed=5)
    check("lease still valid", FALLBACK, code=6, NAS_RUNNER_OUTAGE_UNTIL=str(NOW + 900))
    check("lease expired during timeout", code=28, elapsed=5, NAS_RUNNER_OUTAGE_UNTIL=str(NOW + 4))
    check("capacity before lease", overflow=True, NAS_RUNNER_OUTAGE_UNTIL=str(NOW + 900))


def main():
    assert WORKFLOW_TEXT.split("permissions:", 1)[1].split("jobs:", 1)[0].strip() == "contents: read"
    assert "uses:" not in WORKFLOW_TEXT
    snapshots()
    cases = [
        # name, heartbeat, lease, fork, force, linux_runner, expected
        ("idle", str(NOW - 10), "", False, "", "", NAS),
        ("busy or stale", str(NOW - 120), "", False, "", "", NAS),
        ("absent heartbeat", "", "", False, "", "", NAS),
        ("malformed heartbeat", "invalid", "", False, "", "", NAS),
        ("future heartbeat", str(NOW + 100), "", False, "", "", NAS),
        ("confirmed outage", str(NOW - 120), str(NOW + 300), False, "", "", FALLBACK),
        ("fresh idle overrides outage", str(NOW - 10), str(NOW + 300), False, "", "", NAS),
        ("expired outage", "", str(NOW - 1), False, "", "", NAS),
        ("overlong outage lease", "", str(NOW + 901), False, "", "", NAS),
        ("invalid outage lease", "", "08", False, "", "", NAS),
        ("fork stays isolated during outage", "", str(NOW + 300), True, "", "", "ubuntu-latest"),
        ("durable force true", str(NOW - 10), "", False, "true", "", FALLBACK),
        ("durable force TRUE", str(NOW - 10), "", False, "TRUE", "", FALLBACK),
        ("durable force 1", "", "", False, "1", "", FALLBACK),
        ("durable force yes", "", "", False, "yes", "", FALLBACK),
        ("durable force on", "", "", False, " on ", "", FALLBACK),
        ("durable force false keeps NAS", str(NOW - 10), "", False, "false", "", NAS),
        ("durable force empty keeps NAS", "", "", False, "", "", NAS),
        ("durable force wins over idle", str(NOW - 10), str(NOW + 300), False, "true", "", FALLBACK),
        ("LINUX_RUNNER blacksmith", str(NOW - 10), "", False, "", "blacksmith", FALLBACK),
        ("LINUX_RUNNER BLACKSMITH", str(NOW - 10), "", False, "", "BLACKSMITH", FALLBACK),
        ("LINUX_RUNNER other keeps NAS", str(NOW - 10), "", False, "", "nas", NAS),
        ("GitHub-hosted bootstrap", "", "", False, "", "github-hosted", "ubuntu-latest"),
        ("GitHub-hosted normalized", "", "", False, "", " GITHUB-HOSTED ", "ubuntu-latest"),
        ("durable Blacksmith override beats bootstrap", "", "", False, "true", "github-hosted", FALLBACK),
        ("fork stays isolated under bootstrap", "", "", True, "", "github-hosted", "ubuntu-latest"),
        ("fork stays isolated under force", "", str(NOW + 300), True, "true", "blacksmith", "ubuntu-latest"),
    ]
    cases = [(*c, '', False, False, False) for c in cases]
    cases += [
        ('overflow available', '', '', False, '', '', NAS, str(NOW - 5), True, True, True),
        ('NAS idle wins', str(NOW - 10), '', False, '', '', NAS, str(NOW - 5), True, True, False),
        ('overflow opt-in required', '', '', False, '', '', NAS, str(NOW - 5), False, True, False),
        ('overflow event required', '', '', False, '', '', NAS, str(NOW - 5), True, False, False),
        ('fork denied', '', '', True, '', '', 'ubuntu-latest', str(NOW - 5), True, True, False),
        ('force Blacksmith wins', '', '', False, 'true', '', FALLBACK, str(NOW - 5), True, True, False),
        ('GitHub-hosted wins', '', '', False, '', 'github-hosted', 'ubuntu-latest', str(NOW - 5), True, True, False),
        ('overflow before outage lease', '', str(NOW + 300), False, '', '', NAS, str(NOW - 5), True, True, True),
        ('stale overflow', '', '', False, '', '', NAS, str(NOW - 21), True, True, False),
        ('future overflow', '', '', False, '', '', NAS, str(NOW + 1), True, True, False),
        ('invalid overflow', '', '', False, '', '', NAS, 'junk', True, True, False),
        ('zero overflow', '', '', False, '', '', NAS, '0', True, True, False),
    ]
    for name, heartbeat, lease, fork, force, linux_runner, expected, overflow_heartbeat, allow, eligible, want_overflow in cases:
        check(name, expected, want_overflow, calls=0, GITHUB_RUN_ID="",
              FORK_PR=str(fork).lower(), FORCE_BLACKSMITH_LINUX=force,
              LINUX_RUNNER=linux_runner, NAS_RUNNER_HEARTBEAT=heartbeat,
              NAS_RUNNER_OUTAGE_UNTIL=lease, HYPER_MS_LIN_IDLE_HEARTBEAT=overflow_heartbeat,
              ALLOW_OVERFLOW=str(allow).lower(), ELIGIBLE_EVENT=str(eligible).lower())


if __name__ == "__main__":
    main()
