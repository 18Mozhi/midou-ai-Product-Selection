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
COORD = runpy.run_path(os.environ.get("SCOUTOPS_TASK_COORDINATOR_SOURCE", str(SCRIPTS / "baota-account-release-coordinator.py")))
INSTALL = runpy.run_path(str(SCRIPTS / "baota-account-runtime-install.py"))


class Stream(io.BytesIO):
    def close(self):
        self.saved = self.getvalue()
        super().close()


class Child:
    def __init__(self, mutation=False, rebase=False):
        self.stdin = Stream()
        statuses = ("fenced", "retained_verified", "fenced", "retained_verified", "released") if not mutation else (
            "fenced", "pristine_verified", "compatibility_verified", "retained_verified",
            {"status": "purged", "verification": {"status": "matched", "execution_tables_empty": 9}},
            "install_intent_recorded", "retained_verified", "released")
        if rebase:
            statuses = ("fenced", {"status": "compatibility_verified", "rebase": True, "executed_statements": 91},
                "retained_verified", {"status": "purged", "verification": {"status": "matched", "execution_tables_empty": 9}},
                "install_intent_recorded", "retained_verified", "released")
        self.stdout = Stream(b''.join((json.dumps({"status": s} if isinstance(s, str) else s) + '\n').encode() for s in statuses))
        self.exit = None
        self.terminated = False
    def poll(self): return self.exit
    def wait(self, timeout=None): self.exit = 0 if self.exit is None else self.exit; return self.exit
    def terminate(self): self.terminated = True; self.exit = -15


class TaskCleanupSessionTest(unittest.TestCase):
    def fixture(self, action, mutation=False, rebase=False, dba=False):
        with tempfile.TemporaryDirectory(prefix="scoutops-task-session-") as d:
            root = pathlib.Path(d).resolve()
            stage = root / "config" / ("account-release-" + "a" * 40)
            entry = stage / "backend/scripts/serve-task-cleanup-node-only.mjs"
            entry.parent.mkdir(parents=True)
            entry.write_bytes(b"immutable module")
            (root / "backend/node_modules").mkdir(parents=True)
            (root / "runtime/tmp").mkdir(parents=True)
            (root / "config/release.env").write_bytes(b"public fixture release")
            manifest = {"build_sha": "a" * 40, "files": {"backend/scripts/serve-task-cleanup-node-only.mjs": hashlib.sha256(entry.read_bytes()).hexdigest()}}
            (stage / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            identity = {"python_identity": {"pid": 99, "start_ticks": 100}, "pause_owner": "owner"}
            obj = types.SimpleNamespace(stage_path=stage, build_sha="a" * 40, plan="b" * 64, sealed_records="20440",
                staged_manifest_sha=INSTALL["sha256_file"](stage / "manifest.json"),
                task_cleanup_boundary=types.SimpleNamespace(identity=identity, hashes={"module": "hash"}),
                claim_drain=types.SimpleNamespace(pause_attempted=True), parts={"install": INSTALL})
            if mutation:
                obj.task_cleanup_approved_operation = {"approval_sha": "d" * 64,
                    "expectedSchemaSha256": "c" * 64, "moduleChangesSha256": "e" * 64,
                    "releaseBeforeSha256": "f" * 64}
            if rebase:
                opts = dict(expectedRuntimeJournalSha256="0" * 64, expectedReplacementForwardSha256="1" * 64, expectedBeforeDefinitionsSha256="2" * 64,
                    expectedAfterDefinitionsSha256="3" * 64, reconciliationInput={"fixture": True})
                obj.task_cleanup_rebase = True
                obj.task_cleanup_rebase_options = opts
                obj.task_cleanup_rebase_approval_sha = "9" * 64
                obj.task_cleanup_approved_operation.update(rebaseApprovalSha256="9" * 64, rebaseOptions=opts)
            if dba:
                obj.task_cleanup_dba_rebase = True
                obj.task_cleanup_dba_approval_sha = "8" * 64
                obj.task_cleanup_approved_operation["dbaApprovalSha256"] = "8" * 64
            child = Child(mutation, rebase); calls = []
            def popen(command, **kw):
                self.assertIn("--internal-approved-dba-rebase-stdio" if dba else "--internal-approved-rebase-stdio" if rebase else "--internal-approved-mutation-stdio" if mutation else "--internal-verify-stdio", command)
                self.assertEqual(kw["cwd"], str(stage / "backend"))
                self.assertFalse(kw.get("shell", False))
                self.assertTrue((stage / "backend/node_modules").is_symlink())
                calls.append(command); return child
            def receive(session, expected, timeout):
                if expected == "fenced" and session.process.stdout.tell() == 0:
                    self.assertIsNone(timeout, "full ownership scan must not inherit the old 30-second handshake timeout")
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

    def test_explicit_approved_mode_is_separate_from_loaded_binding_and_records_purge_result(self):
        def action(f):
            with f.method(f.obj, {}, "c" * 64, approval_sha="d" * 64) as session:
                session.verify_pristine(); session.apply_compatibility(); session.verify_retained()
                result = session.purge_history(); self.assertEqual(result["verification"]["execution_tables_empty"], 9)
                session.begin_install(); session.verify_retained()
            sent = [json.loads(x) for x in f.child.stdin.saved.splitlines()]
            self.assertEqual(sent[0]["moduleChangesSha256"], "e" * 64)
            self.assertNotIn("policy", sent[0])
            self.assertEqual([x["action"] for x in sent[1:]], ["verify_pristine", "apply_compatibility", "verify_retained", "purge", "begin_install", "verify_retained", "release"])
            self.assertTrue(f.obj.task_cleanup_database_released)
        self.fixture(action, mutation=True)

    def test_actual_readonly_precheck_binds_changes_before_pause_and_removes_own_link(self):
        def action(f):
            method = COORD["BaoTaRelease"].verify_task_cleanup_approval
            observed = []
            changes = {"scripts/fixture.mjs": {"before": None, "after": "e" * 64}}
            def run(command, **kw):
                self.assertIn("--internal-check-approval", command)
                binding = json.loads(kw["input"])
                self.assertEqual(binding["moduleChangesSha256"], COORD["task_cleanup_changes_sha"](changes))
                self.assertNotIn("policy", binding)
                observed.append(command)
                return types.SimpleNamespace(returncode=0, stdout=json.dumps({"status": "approval_verified", "build_sha": "a" * 40}))
            with patch.object(method.__globals__["subprocess"], "run", side_effect=run):
                release_sha = hashlib.sha256((f.stage.parent / "release.env").read_bytes()).hexdigest()
                method(f.obj, {}, "c" * 64, changes, release_sha, "d" * 64)
            self.assertEqual(len(observed), 1)
            self.assertEqual(f.calls, [])
            self.assertFalse((f.stage / "backend/node_modules").exists())
            self.assertEqual(f.obj.task_cleanup_approved_operation["approval_sha"], "d" * 64)
        self.fixture(action)

    def test_rebase_selected_session_uses_separate_cli_receipt_and_skips_old_pristine(self):
        def action(f):
            with f.method(f.obj, {}, "c" * 64, approval_sha="d" * 64) as session:
                session.rebase_compatibility(); session.verify_retained(); session.purge_history()
                session.begin_install(); session.verify_retained()
            sent = [json.loads(line) for line in f.child.stdin.saved.splitlines()]
            self.assertEqual(sent[0]["rebaseOptions"], f.obj.task_cleanup_rebase_options)
            self.assertEqual([x["action"] for x in sent[1:]], ["rebase_compatibility", "verify_retained", "purge", "begin_install", "verify_retained", "release"])
            self.assertEqual(f.calls[0][-1], "9" * 64)
            self.assertFalse(f.child.terminated)
        self.fixture(action, mutation=True, rebase=True)

    def test_rebase_parameter_drift_after_precheck_rejects_before_subprocess(self):
        def action(f):
            f.obj.task_cleanup_rebase_options = dict(f.obj.task_cleanup_rebase_options, reconciliationInput={"changed": True})
            with self.assertRaisesRegex(RuntimeError, "rebase_precheck_required"):
                with f.method(f.obj, {}, "c" * 64, approval_sha="d" * 64): self.fail()
            self.assertEqual(f.calls, [])
        self.fixture(action, mutation=True, rebase=True)

    def test_dba_session_dispatches_pinned_approval_and_retains_original_commands(self):
        def action(f):
            with f.method(f.obj, {}, "c" * 64, approval_sha="d" * 64) as session:
                session.rebase_compatibility(); session.verify_retained(); session.purge_history()
                session.begin_install(); session.verify_retained()
            self.assertEqual(f.calls[0][-2:], ["9" * 64, "8" * 64])
            self.assertFalse(f.child.terminated)
            self.assertTrue(f.obj.task_cleanup_database_released)
        self.fixture(action, mutation=True, rebase=True, dba=True)

    def test_dba_pin_drift_after_precheck_refuses_before_child_process(self):
        def action(f):
            f.obj.task_cleanup_dba_approval_sha = "7" * 64
            with self.assertRaisesRegex(RuntimeError, "dba_precheck_required"):
                with f.method(f.obj, {}, "c" * 64, approval_sha="d" * 64): self.fail()
            self.assertEqual(f.calls, [])
        self.fixture(action, mutation=True, rebase=True, dba=True)


if __name__ == "__main__":
    unittest.main()
