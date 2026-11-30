import hashlib
import io
import json
import os
import pathlib
import runpy
import tempfile
import types
import unittest
from unittest.mock import patch


SCRIPTS = pathlib.Path(__file__).parents[2] / "scripts"
COORD = runpy.run_path(str(SCRIPTS / "baota-account-release-coordinator.py"))
INSTALL = runpy.run_path(str(SCRIPTS / "baota-account-runtime-install.py"))


class Stream(io.BytesIO):
    def close(self):
        self.saved = self.getvalue()
        super().close()


class Child:
    def __init__(self):
        self.stdin = Stream()
        self.stdout = Stream(b''.join((json.dumps({"status": s}) + '\n').encode() for s in
            ("fenced", "retained_verified", "fenced", "retained_verified", "released")))
        self.exit = None
        self.terminated = False
    def poll(self): return self.exit
    def wait(self, timeout=None): self.exit = 0 if self.exit is None else self.exit; return self.exit
    def terminate(self): self.terminated = True; self.exit = -15


class TaskCleanupSessionTest(unittest.TestCase):
    def fixture(self, action):
        with tempfile.TemporaryDirectory(prefix="scoutops-task-session-") as d:
            root = pathlib.Path(d).resolve()
            stage = root / "config" / ("account-release-" + "a" * 40)
            entry = stage / "backend/scripts/serve-task-cleanup-node-only.mjs"
            entry.parent.mkdir(parents=True)
            entry.write_bytes(b"immutable module")
            (root / "backend/node_modules").mkdir(parents=True)
            manifest = {"build_sha": "a" * 40, "files": {"backend/scripts/serve-task-cleanup-node-only.mjs": hashlib.sha256(entry.read_bytes()).hexdigest()}}
            (stage / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            identity = {"python_identity": {"pid": 99, "start_ticks": 100}, "pause_owner": "owner"}
            obj = types.SimpleNamespace(stage_path=stage, build_sha="a" * 40, plan="b" * 64, sealed_records="20440",
                staged_manifest_sha=INSTALL["sha256_file"](stage / "manifest.json"),
                task_cleanup_boundary=types.SimpleNamespace(identity=identity, hashes={"module": "hash"}),
                claim_drain=types.SimpleNamespace(pause_attempted=True), parts={"install": INSTALL})
            child = Child(); calls = []
            def popen(command, **kw):
                self.assertIn("--internal-verify-stdio", command)
                self.assertEqual(kw["cwd"], str(stage / "backend"))
                self.assertFalse(kw.get("shell", False))
                self.assertTrue((stage / "backend/node_modules").is_symlink())
                calls.append(command); return child
            def receive(session, expected, timeout):
                value = json.loads(session.process.stdout.readline())
                self.assertEqual(value["status"], expected)
                return value
            method = COORD["BaoTaRelease"].task_cleanup_database_session
            link = stage / "backend/node_modules"
            real_symlink = pathlib.Path.is_symlink
            real_readlink = os.readlink
            # Windows lacks symlink privilege. Model ONLY this one dependency
            # link; actual package files, SHA reads, streams and cleanup remain real.
            def symlink_to(path, target, target_is_directory=False):
                self.assertEqual(path, link); self.assertEqual(target, root / "backend/node_modules")
                path.write_bytes(b"fixture link")
            def is_symlink(path): return path.exists() if path == link else real_symlink(path)
            def readlink(path, *args, **kwargs):
                return str(root / "backend/node_modules") if pathlib.Path(path) == link else real_readlink(path, *args, **kwargs)
            with patch.dict(method.__wrapped__.__globals__, ROOT=root), patch.object(method.__wrapped__.__globals__["subprocess"], "Popen", side_effect=popen), patch.object(COORD["TaskCleanupProcess"], "receive", receive), patch.object(pathlib.Path, "symlink_to", symlink_to), patch.object(pathlib.Path, "is_symlink", is_symlink), patch.object(os, "readlink", readlink):
                action(types.SimpleNamespace(obj=obj, method=method, child=child, stage=stage, identity=identity, calls=calls))

    def test_actual_context_sends_binding_fences_inline_and_cleans_only_its_link(self):
        def action(f):
            with f.method(f.obj, {"schema": "approved"}, "c" * 64) as session:
                self.assertEqual(session.kind, "task_cleanup_node_only")
                self.assertFalse((f.stage / "backend/node_modules").exists())
                session.verify_retained(); session.task_cleanup_fence(f.identity); session.verify_retained()
            sent = [json.loads(x) for x in f.child.stdin.saved.splitlines()]
            self.assertNotIn("policy", sent[0])
            self.assertEqual(sent[0]["identity"], f.identity)
            self.assertEqual([x["action"] for x in sent[1:]], ["verify_retained", "assert_fence", "verify_retained", "release"])
            self.assertFalse(f.child.terminated)
        self.fixture(action)

    def test_parent_identity_drift_cannot_send_install_fence_or_release(self):
        def action(f):
            with self.assertRaisesRegex(RuntimeError, "parent_identity_changed"):
                with f.method(f.obj, {}, "c" * 64) as session:
                    session.task_cleanup_fence({"different": True})
            self.assertTrue(f.child.terminated)
            self.assertFalse((f.stage / "backend/node_modules").is_symlink())
            self.assertEqual(len(f.child.stdin.saved.splitlines()), 1)
        self.fixture(action)

    def test_manifest_drift_fails_before_any_subprocess(self):
        def action(f):
            (f.stage / "manifest.json").write_text("{}")
            with self.assertRaisesRegex(RuntimeError, "manifest_changed"):
                with f.method(f.obj, {}, "c" * 64): self.fail()
            self.assertEqual(f.calls, [])
        self.fixture(action)


if __name__ == "__main__":
    unittest.main()
