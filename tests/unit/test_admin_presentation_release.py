import copy
import hashlib
from pathlib import Path
import runpy
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
mod = runpy.run_path(str(ROOT / "scripts/baota-admin-presentation-release.py"))


class PresentationRelease(unittest.TestCase):
    def test_exact_source_scope(self):
        mod["validate_source_changes"](["scripts/baota-admin-presentation-release.py"])
        for files in ([], ["apps/api/src/server.ts"], ["apps/web/src/components/CollectionTaskCenter.vue"], ["scripts/baota-account-static-release.py"]):
            with self.assertRaises(RuntimeError): mod["validate_source_changes"](files)

    def sample(self):
        return {"backend": {"x": "hash"}, "node": [{"pid": 1}], "python": [{"pid": 2}], "release": "hash", "stable": {"helper": "hash"}, "assets": {"old.js": "hash"}, "index": mod["BEFORE_INDEX"]}

    def test_protected_state_drift_rejected(self):
        before = self.sample()
        mod["verify_snapshot"](before, before)
        for key in ("backend", "node", "python", "release", "stable", "assets", "index"):
            current = copy.deepcopy(before); current[key] = "drift"
            with self.assertRaises((RuntimeError, AttributeError)): mod["verify_snapshot"](current, before)

    def test_only_content_addressed_additions_and_expected_index(self):
        before = self.sample(); current = copy.deepcopy(before)
        current["assets"]["new.js"] = "new"; mod["verify_snapshot"](current, before)
        current["index"] = hashlib.sha256(b"new index").hexdigest()
        mod["verify_snapshot"](current, before, b"new index")
        with self.assertRaises(RuntimeError): mod["verify_snapshot"](current, before, b"other index")

    def test_cli_rejects_mixed_actions_and_migration_before_connection(self):
        for extra in (["--frontend-only"], ["--plan-sha256", "x"], ["--task-cleanup-operation", "x"], ["--expected-previous-sha", "x"]):
            p = subprocess.run([sys.executable, "-B", "scripts/deploy-account-baota.py", "--admin-presentation-only", *extra], cwd=ROOT, capture_output=True)
            self.assertEqual(p.returncode, 2)

    def test_cleanup_supports_panel_python_36(self):
        import inspect
        source = inspect.getsource(mod["publish"])
        self.assertNotIn("missing_ok", source)
        self.assertIn("except FileNotFoundError:pass", source)

    def test_publish_never_invokes_restart_or_mutates_runtime(self):
        import inspect
        s = inspect.getsource(mod["install"])
        for word in ("restart_project", "start_process", "stop_process", "UPDATE ", "DELETE FROM", "shutil", "copyfile"):
            self.assertNotIn(word, s)
        self.assertIn('static["install"]', s)
        self.assertIn('check(RUNTIME)', s)
        self.assertIn('EXPECTED_INDEX', s)
        self.assertIn('O_EXCL', s)


if __name__ == "__main__": unittest.main()
