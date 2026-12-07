import contextlib
import pathlib
import runpy
import types
import unittest


COORD = runpy.run_path(str(pathlib.Path(__file__).parents[2] / "scripts/baota-account-release-coordinator.py"))
coordinate = COORD["coordinate_task_cleanup_release"]


class Steps:
    build_sha = "a" * 40
    staged_manifest_sha = "b" * 64
    def __init__(self, fault=None):
        self.events = []
        self.fault = fault
        self.claim_drain = types.SimpleNamespace(pause=lambda: self.event("pause"))
    def event(self, name):
        self.events.append(name)
        if self.fault == name: raise RuntimeError(name)
    def verify_task_cleanup_approval(self, *args, fixed=False): self.event("approval_fixed" if fixed else "approval_precheck")
    def verify_task_cleanup_baseline_journal(self): self.event("baseline_journal")
    def journal_task_cleanup(self, phase): self.event(phase)
    def _panel(self, action): self.event(action)
    @contextlib.contextmanager
    def task_cleanup_database_session(self, *args, approval_sha=None):
        if approval_sha != "d" * 64: raise AssertionError("explicit approval missing")
        self.event("lock")
        try: yield self
        finally: self.event("unlock")
    def preflight_task_cleanup_install(self,changes): self.event("install_preflight")
    def verify_pristine(self): self.event("pristine")
    def apply_compatibility(self): self.event("compatibility")
    def verify_retained(self): self.event("retained")
    def purge_history(self):
        self.event("purge")
        return {"verification": {"status": "matched", "execution_tables_empty": 9}}
    def begin_install(self): self.event("install_intent")
    def install_task_cleanup_node_only(self, *args): self.event("install"); return {"status": "installed"}
    def complete_task_cleanup_node_identity(self, *args): self.event("identity"); return {"release_sha256": "f" * 64}
    def activate_task_cleanup_node_only(self): self.event("activate_own_resume")


class TaskCleanupReleaseTest(unittest.TestCase):
    def run_steps(self, obj): return coordinate(obj, {}, "c" * 64, {}, "e" * 64, "d" * 64)

    def test_full_real_coordinator_order_never_uses_legacy_installer_or_python(self):
        steps = Steps(); result = self.run_steps(steps)
        self.assertEqual(steps.events, ["approval_precheck", "baseline_journal", "task_cleanup_prepared", "pause", "quiesce_node_only", "install_preflight", "lock", "pristine",
            "compatibility", "retained", "purge", "install_intent", "install", "identity", "retained", "unlock",
            "task_cleanup_database_verified", "approval_fixed", "activate_own_resume", "runtime_ready"])
        self.assertTrue(result["task_cleanup_complete"])
        self.assertFalse(result["collection_management_complete"])

    def test_missing_approval_cannot_even_pause(self):
        steps = Steps("approval_precheck")
        with self.assertRaisesRegex(RuntimeError, "approval_precheck"): self.run_steps(steps)
        self.assertEqual(steps.events, ["approval_precheck"])

    def test_any_partial_failure_keeps_pause_and_never_auto_restarts_or_replays(self):
        for fault in ("compatibility", "purge", "install", "identity", "task_cleanup_database_verified", "approval_fixed", "activate_own_resume"):
            with self.subTest(fault=fault):
                steps = Steps(fault)
                with self.assertRaisesRegex(RuntimeError, fault): self.run_steps(steps)
                if fault != "activate_own_resume": self.assertNotIn("activate_own_resume", steps.events)
                self.assertNotIn("runtime_ready", steps.events)
                self.assertEqual(steps.events.count(fault), 1)
                self.assertIn("unlock", steps.events)

    def test_invalid_baseline_or_prepared_journal_cannot_pause(self):
        for fault in ("baseline_journal", "task_cleanup_prepared"):
            with self.subTest(fault=fault):
                steps = Steps(fault)
                with self.assertRaisesRegex(RuntimeError, fault): self.run_steps(steps)
                self.assertNotIn("pause", steps.events)
                self.assertNotIn("lock", steps.events)


if __name__ == "__main__": unittest.main()
