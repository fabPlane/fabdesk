"""Exercise the workflow's actual shell with controlled clock and runner signals."""
import json
import os
from pathlib import Path
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github/workflows/select-linux-runner.yml"
NOW = 1790909000
NAS = ["self-hosted", "Linux", "X64", "tf-nas-ephemeral", "fabdesk"]
FALLBACK = "blacksmith-4vcpu-ubuntu-2404"


def main():
    workflow = WORKFLOW.read_text()
    shell = "\n".join(
        line[10:] for line in workflow.split("        run: |\n", 1)[1].splitlines()
    ) + "\n"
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
        with tempfile.NamedTemporaryFile() as output:
            env = dict(
                os.environ,
                FORK_PR=str(fork).lower(),
                BLACKSMITH_RUNNER=FALLBACK,
                FORCE_BLACKSMITH_LINUX=force,
                LINUX_RUNNER=linux_runner,
                NAS_RUNNER_HEARTBEAT=heartbeat,
                NAS_RUNNER_OUTAGE_UNTIL=lease,
                GITHUB_OUTPUT=output.name,
                HYPER_MS_LIN_IDLE_HEARTBEAT=overflow_heartbeat,
                ALLOW_OVERFLOW=str(allow).lower(),
                ELIGIBLE_EVENT=str(eligible).lower(),
            )
            subprocess.run(
                ["bash", "-c", f"date() {{ echo {NOW}; }}\n" + shell],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            lines = Path(output.name).read_text().splitlines()
            assert len(lines) == 2, (name, lines)
            values = dict(line.split('=', 1) for line in lines)
            assert json.loads(values['runner']) == expected, (name, values, expected)
            assert values['overflow'] == str(want_overflow).lower(), (name, values, want_overflow)
        print(f"PASS: {name}")


if __name__ == "__main__":
    main()
