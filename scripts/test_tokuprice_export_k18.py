#!/usr/bin/env python3
"""K18 unit tests for scripts/tokuprice-export.py read-only export boundary."""

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

SCRIPT_PATH = Path(__file__).resolve().parent / "tokuprice-export.py"
SPEC = importlib.util.spec_from_file_location("tokuprice_export", SCRIPT_PATH)
MOD = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(MOD)


class TestTokupriceExportK18Boundary(unittest.TestCase):
    def test_readonly_default_blocks_commit_and_push_without_calling_git(self):
        calls = []

        def fake_git(args):
            calls.append(args)
            return SimpleNamespace(returncode=0, stdout=" M data/export.json\n", stderr="")

        with tempfile.TemporaryDirectory() as tmp:
            checkout = Path(tmp)
            data_dir = checkout / "data"
            data_dir.mkdir()
            out = MOD.write_export_snapshot_readonly(
                {"version": "1.0.0", "models": []},
                data_dir / "export.json",
            )
            self.assertEqual(json.loads(out.read_text(encoding="utf-8"))["version"], "1.0.0")

            # Default env (empty) -> strictly read-only, 0 git calls
            res = MOD.publish_export_snapshot(checkout, argv=[], environ={}, git_runner=fake_git)
            self.assertFalse(res["committed"])
            self.assertFalse(res["pushed"])
            self.assertEqual(calls, [])

            # Missing separate human approval ID -> still blocked, 0 git calls
            res_no_approval = MOD.publish_export_snapshot(
                checkout,
                argv=[],
                environ={
                    "AI_PUBLISH_DISABLED": "false",
                    "TOKUPRICE_EXPORT_ALLOW_PUSH": "true",
                },
                git_runner=fake_git,
            )
            self.assertFalse(res_no_approval["pushed"])
            self.assertEqual(calls, [])

            # --read-only / --snapshot-only overrides env flags -> 0 git calls
            res_flag = MOD.publish_export_snapshot(
                checkout,
                argv=["--read-only"],
                environ={
                    "AI_PUBLISH_DISABLED": "false",
                    "TOKUPRICE_EXPORT_ALLOW_PUSH": "true",
                    "TOKUPRICE_EXPORT_APPROVAL_ID": "ext-push-001",
                },
                git_runner=fake_git,
            )
            self.assertFalse(res_flag["pushed"])
            self.assertEqual(calls, [])

    def test_controlled_push_requires_all_switches_and_human_approval(self):
        calls = []

        def fake_git(args):
            calls.append(args)
            if args[0] == "status":
                return SimpleNamespace(returncode=0, stdout=" M data/export.json\n", stderr="")
            return SimpleNamespace(returncode=0, stdout="", stderr="")

        with tempfile.TemporaryDirectory() as tmp:
            res = MOD.publish_export_snapshot(
                Path(tmp),
                argv=[],
                environ={
                    "AI_PUBLISH_DISABLED": "false",
                    "TOKUPRICE_EXPORT_ALLOW_PUSH": "true",
                    "TOKUPRICE_EXPORT_APPROVAL_ID": "ext-push-abc123",
                },
                git_runner=fake_git,
            )
            self.assertTrue(res["committed"])
            self.assertTrue(res["pushed"])
            self.assertEqual(res["approvalId"], "ext-push-abc123")
            self.assertEqual([c[0] for c in calls], ["status", "add", "commit", "push"])
            self.assertIn("ext-push-abc123", calls[2][2])


if __name__ == "__main__":
    unittest.main()
