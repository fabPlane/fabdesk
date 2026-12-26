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

    def test_selected_verification_cannot_be_skipped(self):
        workflows = WORKFLOW.parent
        for name in ("ci.yml", "mobile.yml"):
            source = (workflows / name).read_text()
            step = source.split("      - name: Require exactly the selected verification path", 1)[1]
            body = textwrap.dedent(step.split("        run: |\n", 1)[1].split("\n\n  #", 1)[0])
            for selection, overflow, normal, owned, want in (
                ("success", "true", "skipped", "success", True),
                ("success", "false", "success", "skipped", True),
                ("success", "true", "skipped", "skipped", False),
                ("success", "false", "skipped", "skipped", False),
                ("success", "true", "success", "success", False),
                ("success", "false", "success", "failure", False),
                ("success", "true", "skipped", "failure", False),
                ("success", "false", "failure", "skipped", False),
                ("failure", "false", "success", "skipped", False),
                ("success", "", "success", "skipped", False),
                ("cancelled", "true", "skipped", "success", False),
            ):
                with self.subTest(workflow=name, selection=selection, overflow=overflow, normal=normal, owned=owned):
                    result = subprocess.run(["bash", "-c", body], env=dict(os.environ,
                        SELECTION=selection, OVERFLOW=overflow, DEFAULT_RESULT=normal,
                        OVERFLOW_RESULT=owned), capture_output=True)
                    self.assertEqual(result.returncode == 0, want)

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
