#!/usr/bin/env python3
"""Exercise the actual shell authorization gate in overflow-verify.yml."""
from pathlib import Path
import os
import subprocess
import textwrap
import unittest

WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/overflow-verify.yml"
SOURCE = WORKFLOW.read_text()
GATE = textwrap.dedent(SOURCE.split("        run: |\n", 1)[1].split("\n\n  core:", 1)[0])
REPO = "fabPlane/fabdesk"


class OverflowGateTest(unittest.TestCase):
    def run_gate(self, repo=REPO, event="pull_request", head=REPO, ref="refs/pull/5/merge", kind="core"):
        env = dict(os.environ, CALLER_REPO=repo, EVENT_NAME=event,
                   HEAD_REPO=head, REF=ref, KIND=kind)
        return subprocess.run(["bash", "-c", GATE], env=env, capture_output=True).returncode

    def test_trusted_pr_and_main_push(self):
        for kind in ("core", "mobile"):
            self.assertEqual(self.run_gate(kind=kind), 0)
            self.assertEqual(self.run_gate(event="push", head="", ref="refs/heads/main", kind=kind), 0)

    def test_untrusted_and_unrecognized(self):
        for kwargs in (
            {"head": "random/fabdesk"},
            {"head": ""},
            {"repo": "random/fabdesk", "head": "random/fabdesk"},
            {"event": "pull_request_target"},
            {"event": "workflow_dispatch"},
            {"event": "workflow_run"},
            {"event": "schedule"},
            {"event": "push", "ref": "refs/heads/feature"},
            {"kind": "release"},
            {"kind": "deploy"},
            {"kind": "core; exit 0"},
        ):
            with self.subTest(kwargs=kwargs):
                self.assertNotEqual(self.run_gate(**kwargs), 0)

    def test_only_group_scoped_jobs_can_run(self):
        for kind in ("core", "mobile"):
            job = SOURCE.split(f"\n  {kind}:\n", 1)[1].split("\n    steps:", 1)[0]
            self.assertIn("needs: authorize", job)
            self.assertIn(f"if: inputs.kind == '{kind}'", job)
            self.assertIn("group: fpci-fabdesk-overflow", job)
            self.assertIn("labels: [self-hosted, Linux, X64, hyper-ms-lin-ephemeral, fabdesk-overflow]", job)
        self.assertNotIn("secrets.", SOURCE)
        self.assertNotIn("pull_request_target:", SOURCE)
        self.assertNotIn("workflow_dispatch:", SOURCE)


if __name__ == "__main__":
    unittest.main()
