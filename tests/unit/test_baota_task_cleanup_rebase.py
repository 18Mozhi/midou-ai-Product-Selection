import copy
import io
import json
import pathlib
import runpy
import subprocess
import sys
import unittest

ROOT = pathlib.Path(__file__).parents[2]
COORD = runpy.run_path(str(ROOT / "scripts/baota-account-release-coordinator.py"))
BASE = runpy.run_path(str(ROOT / "tests/unit/test_baota_account_task_cleanup_release.py"))
PACKAGE = runpy.run_path(str(ROOT / "tests/unit/test_baota_account_task_cleanup_package.py"))

class RebaseSteps(BASE["Steps"]):
    def rebase_compatibility(self): self.event("rebase")

class RebaseTests(unittest.TestCase):
    def operation(self):
        op = PACKAGE["operation"]()
        op.update(protocol="task-cleanup-operation-v2-rebase", rebase_options={
            "expectedRuntimeJournalSha256": "0" * 64,
            "expectedReplacementForwardSha256": "1" * 64,
            "expectedBeforeDefinitionsSha256": "2" * 64,
            "expectedAfterDefinitionsSha256": "3" * 64,
            "reconciliationInput": {"fixture": True}})
        return op

    def test_selected_route_does_not_run_pristine_or_old_apply(self):
        steps = RebaseSteps()
        result = COORD["coordinate_task_cleanup_release"](steps, {}, "c" * 64, {}, "e" * 64, "d" * 64, rebase=True)
        self.assertTrue(result["task_cleanup_complete"])
        self.assertEqual(steps.events.count("rebase"), 1)
        self.assertNotIn("pristine", steps.events)
        self.assertNotIn("compatibility", steps.events)
        self.assertLess(steps.events.index("rebase"), steps.events.index("retained"))
        self.assertLess(steps.events.index("retained"), steps.events.index("purge"))
        self.assertIn("approval_fixed", steps.events)
        self.assertIn("runtime_ready", steps.events)

    def test_rebase_failure_keeps_pause_and_never_purges_or_activates(self):
        steps = RebaseSteps("rebase")
        with self.assertRaisesRegex(RuntimeError, "rebase"):
            COORD["coordinate_task_cleanup_release"](steps, {}, "c" * 64, {}, "e" * 64, "d" * 64, rebase=True)
        self.assertNotIn("purge", steps.events)
        self.assertNotIn("install", steps.events)
        self.assertNotIn("activate_own_resume", steps.events)
        self.assertEqual(steps.events.count("rebase"), 1)
        self.assertIn("unlock", steps.events)

    def test_body_cannot_select_rebase_with_old_route(self):
        op = self.operation()
        with self.assertRaisesRegex(RuntimeError, "operation_invalid"):
            COORD["validate_task_cleanup_operation"](op, op["build_sha"])
        checked = COORD["validate_task_cleanup_operation"](op, op["build_sha"], allow_rebase=True)
        self.assertEqual(checked, op)
        checked["rebase_options"]["reconciliationInput"]["fixture"] = False
        self.assertTrue(op["rebase_options"]["reconciliationInput"]["fixture"])

    def test_selected_rebase_rejects_old_or_expanded_operation(self):
        old = PACKAGE["operation"]()
        with self.assertRaises(RuntimeError):
            COORD["validate_task_cleanup_operation"](old, old["build_sha"], allow_rebase=True)
        for field, value in [("action", "purge"), ("expectedBeforeDefinitionsSha256", "bad")]:
            op = self.operation()
            op["rebase_options"][field] = value
            with self.assertRaises(RuntimeError):
                COORD["validate_task_cleanup_operation"](op, op["build_sha"], allow_rebase=True)

    def test_child_handshake_requires_real91_unknown_contract_before_continuing(self):
        class Process:
            stdin = io.BytesIO()
        child = COORD["TaskCleanupProcess"](Process(), {"fixture": True})
        sent = []
        child.command = sent.append
        for response in [{"status": "compatibility_verified"}, {"status": "compatibility_verified", "rebase": True, "executed_statements": 90}]:
            child.receive = lambda *args: response
            with self.assertRaisesRegex(RuntimeError, "rebase_unverified"):
                child.rebase_compatibility()
        child.receive = lambda *args: {"status": "compatibility_verified", "rebase": True, "executed_statements": 91}
        self.assertEqual(child.rebase_compatibility()["executed_statements"], 91)
        self.assertEqual(sent, ["rebase_compatibility"] * 3)

    def test_real_cli_rejects_mixed_actions_and_missing_rebase_approval_before_io(self):
        commands = [
            ["--task-cleanup-rebase-node-only", "--task-cleanup-node-only"],
            ["--task-cleanup-node-only", "--task-cleanup-rebase-approval-sha256", "a" * 64],
            ["--task-cleanup-rebase-node-only"],
        ]
        for args in commands:
            p = subprocess.run([sys.executable, "-B", str(ROOT / "scripts/deploy-account-baota.py"), *args], capture_output=True, text=True)
            self.assertEqual(p.returncode, 2)
            self.assertNotIn("Windows credential", p.stderr)

if __name__ == "__main__": unittest.main()
