import contextlib
import hashlib
import json
import os
import pathlib
import runpy
import tempfile
import types
import unittest
from unittest.mock import patch


SCRIPTS = pathlib.Path(__file__).parents[2] / "scripts"
INSTALL = runpy.run_path(str(SCRIPTS / "baota-account-runtime-install.py"))
COORD = runpy.run_path(str(SCRIPTS / "baota-account-release-coordinator.py"))
complete = INSTALL["complete_task_cleanup_node_identity"]
BUILD = "a" * 40
OLD = "b" * 40
sha = lambda b: hashlib.sha256(b).hexdigest()


class NodeIdentityTest(unittest.TestCase):
    def fixture(self, action):
        with tempfile.TemporaryDirectory(prefix="scoutops-node-identity-") as d:
            root = pathlib.Path(d).resolve(); stage = root / "config" / ("account-release-" + BUILD)
            stage.mkdir(parents=True)
            fields = {"BUILD_SHA": OLD, "APP_VERSION": "0.1.0", "RELEASE_SOURCE_LOCAL_SHA": OLD,
                "RELEASE_SOURCE_REMOTE_SHA": OLD, "RELEASE_SOURCE_REMOTE_BRANCH": "main",
                "RELEASE_SOURCE_REPOSITORY": "18Mozhi/midou-ai-Product-Selection",
                "ACCOUNT_SCOPE_MODE": "retired", "RELEASE_SOURCE_MIGRATION_VERSION": INSTALL["MIGRATION"]}
            raw = ("\r\n".join(k + "=" + v for k, v in fields.items()) + "\r\n# retain this comment\r\nPRIVATE_CANARY=fixture-only-not-a-secret\r\n").encode()
            release = root / "config/release.env"; release.write_bytes(raw)
            candidate = {**fields, "BUILD_SHA": BUILD, "APP_VERSION": "0.2.0",
                "RELEASE_SOURCE_LOCAL_SHA": BUILD, "RELEASE_SOURCE_REMOTE_SHA": BUILD}
            (stage / "release.env").write_text("\n".join(k + "=" + v for k, v in candidate.items()) + "\n", encoding="utf-8")
            manifest = {"build_sha": BUILD, "files": {"release.env": sha((stage / "release.env").read_bytes())}}
            for name in ("apps/backend/dist/server.js", "apps/worker/dist/index.js", "package-lock.json", "scripts/collection-claim-maintenance.mjs"):
                file = root / "backend" / name; file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(b"approved-node-module"); manifest["files"]["backend/" + name] = sha(file.read_bytes())
            (root / "backend/node_modules").mkdir()
            (root / "backend/node_modules/dependency").write_bytes(b"untouched")
            for name in ("python", "frontend", "runtime/evidence"):
                path = root / name; path.mkdir(parents=True); (path / "retained").write_bytes(b"untouched")
            (stage / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            mode = INSTALL["stat"].S_IMODE
            def adjusted_mode(value):
                return (0o700 if INSTALL["stat"].S_ISDIR(value) else 0o644) if os.name == "nt" else mode(value)
            with patch.dict(complete.__globals__, ROOT=root), patch.object(os, "geteuid", return_value=0, create=True), patch.object(os, "chown", create=True), patch.object(INSTALL["stat"], "S_IMODE", side_effect=adjusted_mode):
                action(types.SimpleNamespace(root=root, stage=stage, release=release, raw=raw,
                    manifest=manifest, digest=sha((stage / "manifest.json").read_bytes())))

    def test_exact_metadata_transition_preserves_unknown_bytes_and_other_runtimes(self):
        def action(f):
            calls = []; result = complete(f.stage, BUILD, f.digest, sha(f.raw), lambda: calls.append(1))
            expected = f.raw.replace(OLD.encode(), BUILD.encode()).replace(b"APP_VERSION=0.1.0", b"APP_VERSION=0.2.0")
            self.assertEqual(f.release.read_bytes(), expected)
            self.assertEqual(result["release_sha256"], sha(expected))
            self.assertEqual(calls, [1, 1, 1])
            for name in ("python/retained", "frontend/retained", "runtime/evidence/retained", "backend/node_modules/dependency"):
                self.assertEqual((f.root / name).read_bytes(), b"untouched")
            journal = f.root / "config" / ("task-node-identity-" + BUILD + ".jsonl")
            self.assertNotIn("PRIVATE_CANARY", journal.read_text())
            self.assertFalse((f.root / "config" / ("task-node-identity-" + BUILD + ".tmp")).exists())
        self.fixture(action)

    def test_complete_inventory_and_original_config_drift_refuse_before_replace(self):
        for fault in ("extra", "missing", "changed", "release", "manifest"):
            def action(f):
                if fault == "extra": (f.root / "backend/unapproved.js").write_bytes(b"extra")
                if fault == "missing": (f.root / "backend/apps/backend/dist/server.js").unlink()
                if fault == "changed": (f.root / "backend/apps/backend/dist/server.js").write_bytes(b"drift")
                if fault == "release": f.release.write_bytes(f.raw + b"changed=1\n")
                if fault == "manifest": f.digest = "f" * 64
                expected = f.release.read_bytes()
                with self.assertRaises(RuntimeError): complete(f.stage, BUILD, f.digest, sha(f.raw), self.fail)
                self.assertEqual(f.release.read_bytes(), expected)
            with self.subTest(fault=fault): self.fixture(action)

    def test_fence_failure_before_replace_cleans_new_temp_and_preserves_original(self):
        def action(f):
            calls = []
            def fence():
                calls.append(1)
                if len(calls) == 2: raise RuntimeError("identity changed")
            with self.assertRaisesRegex(RuntimeError, "identity changed"):
                complete(f.stage, BUILD, f.digest, sha(f.raw), fence)
            self.assertEqual(f.release.read_bytes(), f.raw)
            self.assertFalse(list((f.root / "config").glob("*.tmp")))
        self.fixture(action)

    def test_unknown_existing_temp_is_never_deleted(self):
        def action(f):
            other = f.root / "config" / ("task-node-identity-" + BUILD + ".tmp"); other.write_bytes(b"not ours")
            with self.assertRaises(FileExistsError): complete(f.stage, BUILD, f.digest, sha(f.raw), lambda: None)
            self.assertEqual(other.read_bytes(), b"not ours"); self.assertEqual(f.release.read_bytes(), f.raw)
        self.fixture(action)

    def test_real_runtime_phase_preserves_lock_order_and_never_calls_old_flows(self):
        events = []
        class Steps:
            build_sha = BUILD
            staged_manifest_sha = "c" * 64
            task_cleanup_boundary = object()
            claim_drain = types.SimpleNamespace(pause=lambda: events.append("pause"))
            def _panel(self, action): events.append(action)
            @contextlib.contextmanager
            def task_cleanup_database_session(self, *args):
                events.append("lock")
                try: yield self
                finally: events.append("unlock")
            def verify_retained(self): events.append("retained")
            def preflight_task_cleanup_install(self,*args): events.append("install_preflight")
            def install_task_cleanup_node_only(self, *args): events.append("install"); return {"status": "installed"}
            def complete_task_cleanup_node_identity(self, *args): events.append("identity"); return {"release_sha256": "d" * 64}
            def activate_task_cleanup_node_only(self): events.append("activate-own-resume")
        result = COORD["coordinate_task_cleanup_node_runtime"](Steps(), {}, "e" * 64, {}, "f" * 64)
        self.assertEqual(events, ["pause", "quiesce_node_only", "install_preflight", "lock", "retained", "install", "identity", "retained", "unlock", "activate-own-resume"])
        self.assertFalse(result["task_cleanup_complete"])

    def test_real_coordinator_completion_and_activation_require_released_session(self):
        def action(f):
            identity = {"python_identity": {"pid": 99, "start_ticks": 100}, "pause_owner": "owner"}
            events = []
            obj = types.SimpleNamespace(stage_path=f.stage, build_sha=BUILD, staged_manifest_sha=f.digest,
                task_cleanup_boundary=types.SimpleNamespace(identity=identity), parts={"install": INSTALL},
                claim_drain=types.SimpleNamespace(pause_attempted=True, resume_owned=lambda: events.append("resume")),
                _panel=lambda a: events.append(a) or {"account_routes_verified": True})
            db = types.SimpleNamespace(kind="task_cleanup_node_only", task_cleanup_fence=lambda i: self.assertEqual(i, identity))
            method = COORD["BaoTaRelease"].complete_task_cleanup_node_identity
            receipt = method(obj, db, {"status": "node_modules_installed", "build_sha": BUILD}, sha(f.raw))
            self.assertEqual(receipt["status"], "node_identity_installed")
            activate = COORD["BaoTaRelease"].activate_task_cleanup_node_only
            with patch.dict(activate.__globals__, ROOT=f.root):
                with self.assertRaisesRegex(RuntimeError, "identity_unverified"): activate(obj)
                self.assertEqual(events, [])
                obj.task_cleanup_database_released = True
                activate(obj)
                self.assertEqual(events, ["activate_node_only", "resume"])
                f.release.write_bytes(b"drift")
                with self.assertRaisesRegex(RuntimeError, "identity_unverified"): activate(obj)
        self.fixture(action)

    def test_failure_after_config_replace_reports_partial_identity_without_replay(self):
        def action(f):
            calls = []
            def fence():
                calls.append(1)
                if len(calls) == 3: raise RuntimeError("post-replace boundary lost")
            with self.assertRaisesRegex(RuntimeError, "post-replace"):
                complete(f.stage, BUILD, f.digest, sha(f.raw), fence)
            self.assertNotEqual(f.release.read_bytes(), f.raw)
            self.assertIn(("BUILD_SHA=" + BUILD).encode(), f.release.read_bytes())
            journal = (f.root / "config" / ("task-node-identity-" + BUILD + ".jsonl")).read_text()
            self.assertIn('"phase": "replace_intent"', journal)
            self.assertNotIn('"phase": "identity_installed"', journal)
        self.fixture(action)


if __name__ == "__main__": unittest.main()
