import ast
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import stat
import sys
import tarfile
import tempfile
import types
import unittest
import zipfile
from unittest.mock import patch


SCRIPTS = Path(__file__).parents[2] / "scripts"
STATIC = runpy.run_path(os.environ.get("SCOUTOPS_STATIC_RELEASE_SOURCE", str(SCRIPTS / "baota-account-static-release.py")))
BUILD = "a" * 40
SHA = lambda value: hashlib.sha256(value).hexdigest()
HELPER = "browser-helper/scoutops-browser-helper.zip"
ASSET = "assets/index-12345678.js"


def archive(entries):
    result = io.BytesIO()
    with tarfile.open(fileobj=result, mode="w:gz") as tar:
        for name, data in entries:
            item = tarfile.TarInfo(name)
            item.size = len(data)
            tar.addfile(item, io.BytesIO(data))
    return result.getvalue()


class SameVersionFrontendTest(unittest.TestCase):
    @contextlib.contextmanager
    def fixture(self):
        with tempfile.TemporaryDirectory(prefix="scoutops-same-version-front-") as d:
            root = Path(d).resolve()
            for name in ("frontend/assets", "frontend/browser-helper", "backend/apps/api/dist", "backend/node_modules",
                    "config", "runtime/tmp", "source/apps/web/dist/browser-helper", "source/apps/web/dist/assets"):
                (root / name).mkdir(parents=True, exist_ok=True)
            (root / "config/account-release.lock").write_bytes(b"")
            (root / "config/account-release.lock").chmod(0o600)
            state = (json.dumps({"phase": "runtime_ready", "build_sha": BUILD, "plan_sha": "b" * 64}) + "\n").encode()
            (root / "config/account-release-state.json").write_bytes(state)
            release = ("BUILD_SHA=" + BUILD + "\nACCOUNT_SCOPE_MODE=retired\nRELEASE_SOURCE_MIGRATION_VERSION=0197_retire_tenancy_roots.up.sql\n").encode()
            (root / "config/release.env").write_bytes(release)
            (root / "frontend/index.html").write_bytes(b"old index")
            (root / "frontend" / HELPER).write_bytes(b"old helper")
            backend = root / "backend/apps/api/dist/app.js"
            backend.write_bytes(b"same-version runtime\n" * 9000)  # Not the legacy 128KiB leaf overlay.
            (root / "backend/node_modules/dependency.txt").write_bytes(b"existing dependency is not a runtime package file")
            stable = {}
            for name in STATIC["STABLE"] - {HELPER}:
                data = ("public " + name).encode()
                (root / "frontend" / name).write_bytes(data)
                stable[name] = SHA(data)
                (root / "source/apps/web/dist" / name).write_bytes(data)
            html = ('<script src="/' + ASSET + '"></script>').encode()
            helper_buffer = io.BytesIO()
            with zipfile.ZipFile(helper_buffer, "w") as helper_zip:
                helper_zip.writestr("scoutops-browser-helper/manifest.json", json.dumps({"manifest_version": 3, "name": "fixture", "version": "1.0.3"}))
                helper_zip.writestr("scoutops-browser-helper/content-bridge.js", "// same-source fixture")
            helper = helper_buffer.getvalue()
            entries = [("index.html", html), (ASSET, b"same-source Vue fixture"), (HELPER, helper)]
            for name, data in entries:
                (root / "source/apps/web/dist" / name).write_bytes(data)
            upload = root / "runtime/tmp/frontend.tar.gz"
            upload.write_bytes(archive(entries))
            proof = {"backend": {"apps/api/dist/app.js": SHA(backend.read_bytes())}, "stable": stable, "helper_sha256": SHA(helper)}
            panel = types.SimpleNamespace(M=lambda table: types.SimpleNamespace(where=lambda *args: types.SimpleNamespace(
                find=lambda: {"name": "midouai.medouai.com", "path": str(root / "frontend")})))
            with contextlib.ExitStack() as stack:
                # Windows-only POSIX metadata/lock adaptation. All file bodies,
                # tar parsing, hashes, replacement, fsync and readback are real.
                if os.name == "nt":
                    original_stat = Path.stat
                    original_fstat = os.fstat
                    def adjusted(path, *args, **kwargs):
                        value = original_stat(path, *args, **kwargs)
                        fields = list(value)
                        fields[0] = stat.S_IFMT(value.st_mode) | (0o700 if stat.S_ISDIR(value.st_mode) else 0o600)
                        return os.stat_result(fields)
                    stack.enter_context(patch.object(Path, "stat", adjusted))
                    def adjusted_fstat(fd):
                        value = original_fstat(fd)
                        fields = list(value)
                        fields[0] = stat.S_IFMT(value.st_mode) | 0o600
                        return os.stat_result(fields)
                    stack.enter_context(patch.object(os, "fstat", adjusted_fstat))
                    stack.enter_context(patch.object(os, "geteuid", return_value=0, create=True))
                    stack.enter_context(patch.object(os, "O_NOFOLLOW", 0, create=True))
                    stack.enter_context(patch.object(os, "O_NONBLOCK", 0, create=True))
                    stack.enter_context(patch.object(os, "fchmod", lambda fd, mode: None, create=True))
                    stack.enter_context(patch.dict(sys.modules, fcntl=types.SimpleNamespace(flock=lambda *args: None, LOCK_EX=2, LOCK_NB=4)))
                yield types.SimpleNamespace(root=root, proof=proof, upload=upload, backend=backend, panel=panel,
                    release=release, state=state, helper=helper, html=html, entries=entries)

    def install(self, f, check=lambda *args, **kw: None):
        return STATIC["install"](f.root, f.upload, SHA(f.upload.read_bytes()), BUILD, BUILD, f.panel, check, same_version=f.proof)

    def test_real_files_publish_vue_and_pinned_helper_without_touching_node_or_history(self):
        with self.fixture() as f:
            calls = []
            result = self.install(f, lambda *args, **kw: calls.append((args, kw)))
            self.assertTrue(result["status"])
            self.assertEqual((f.root / "frontend/index.html").read_bytes(), f.html)
            self.assertEqual((f.root / "frontend" / HELPER).read_bytes(), f.helper)
            self.assertEqual((f.root / "config/release.env").read_bytes(), f.release)
            self.assertEqual((f.root / "config/account-release-state.json").read_bytes(), f.state)
            self.assertEqual(SHA(f.backend.read_bytes()), f.proof["backend"]["apps/api/dist/app.js"])
            self.assertEqual(len(calls), 2)
            self.assertTrue(all(not kwargs for _, kwargs in calls))  # No degraded/backpressure exemption.
            self.assertFalse(list((f.root / "frontend").rglob(".static-upload-*")))

    def test_drift_extra_or_missing_runtime_and_stable_asset_stop_before_publication(self):
        for fault in ("drift", "extra", "missing", "stable"):
            with self.subTest(fault=fault), self.fixture() as f:
                if fault == "drift": f.backend.write_bytes(b"wrong runtime")
                if fault == "extra": (f.root / "backend/unapproved.txt").write_bytes(b"extra")
                if fault == "missing": f.backend.unlink()
                if fault == "stable": (f.root / "frontend/favicon.svg").write_bytes(b"changed stable")
                with self.assertRaisesRegex(RuntimeError, "frontend_same_version_"):
                    self.install(f)
                self.assertEqual((f.root / "frontend/index.html").read_bytes(), b"old index")
                self.assertEqual((f.root / "frontend" / HELPER).read_bytes(), b"old helper")

    def test_health_failure_is_not_waived_and_cannot_write_static_files(self):
        with self.fixture() as f:
            def blocked(*args, **kwargs):
                self.assertEqual(kwargs, {})
                raise RuntimeError("frontend_runtime_health_failed:available")
            with self.assertRaisesRegex(RuntimeError, "health_failed"):
                self.install(f, blocked)
            self.assertEqual((f.root / "frontend/index.html").read_bytes(), b"old index")
            self.assertEqual((f.root / "frontend" / HELPER).read_bytes(), b"old helper")

    def test_helper_is_exact_required_and_never_allowed_by_the_legacy_bundle(self):
        with self.fixture() as f:
            with self.assertRaisesRegex(RuntimeError, "frontend_invalid_asset"):
                STATIC["read_bundle"](f.upload.read_bytes())
            for entries in (f.entries[:-1], f.entries[:-1] + [(HELPER, b"wrong helper")], f.entries + [("favicon.svg", b"not permitted")]):
                with self.subTest(entries=len(entries)):
                    f.upload.write_bytes(archive(entries))
                    with self.assertRaisesRegex(RuntimeError, "frontend_helper_digest_changed|frontend_invalid_asset"):
                        self.install(f)
                    self.assertEqual((f.root / "frontend/index.html").read_bytes(), b"old index")

    def test_forged_paths_and_mixed_version_or_legacy_overlay_are_rejected(self):
        with self.fixture() as f:
            f.proof["backend"]["../outside"] = "a" * 64
            with self.assertRaisesRegex(RuntimeError, "proof_invalid"):
                self.install(f)
            for previous, overlay in (("b" * 40, None), (BUILD, {})):
                with self.assertRaisesRegex(RuntimeError, "identity_invalid"):
                    STATIC["install"](f.root, f.upload, SHA(f.upload.read_bytes()), BUILD, previous, f.panel,
                        lambda *a: None, required_node=overlay, same_version=f.proof)

    def test_complete_source_to_bundle_to_real_install_uses_same_version_proof(self):
        with self.fixture() as f:
            repo = f.root / "source"
            events = []
            def git(command, **kwargs):
                args = command[1:]
                if args == ["rev-parse", "HEAD"]: return BUILD.encode()
                if args == ["status", "--porcelain"]: return b""
                if args == ["remote", "get-url", "origin"]: return b"https://github.com/fixture/repo.git"
                if args == ["ls-remote", "--exit-code", "origin", "refs/heads/main"]: return (BUILD + "\trefs/heads/main").encode()
                self.fail("unapproved git command " + repr(args))
            @contextlib.contextmanager
            def ssh_connection(deploy):
                events.append("ssh")
                yield object()
            def transfer(ssh, archive_path, target, on_open):
                Path(target).write_bytes(archive_path.read_bytes())
                on_open()
                events.append("upload")
            def remote(ssh, source, timeout):
                if "try: p.unlink()" in source:
                    for p in (f.root / "runtime/tmp").glob("scoutops-static-*.tar.gz"): p.unlink()
                    events.append("own_upload_removed")
                else: events.append("readonly_upload_directory")
                return {"status": True}
            def execute(ssh, source, python):
                events.append("stdin_install")
                values = ast.literal_eval(ast.parse(source).body[1].value)
                root, uploaded, digest, build, previous, overlay, proof, helper_digest = values
                self.assertIsNone(helper_digest)
                self.assertIsNone(overlay)
                self.assertEqual(proof, f.proof)
                return STATIC["install"](Path(root), Path(uploaded), digest, build, previous, f.panel,
                    lambda *args, **kwargs: self.assertFalse(kwargs), overlay, proof)
            def member_source(path):
                return {"payload_members": lambda *args, **kwargs: {"backend/apps/api/dist/app.js": f.backend}}
            deploy = {"normalize_github_repository": lambda url: "fixture/repo", "EXPECTED_GITHUB_REPOSITORY": "fixture/repo",
                "verify_production_sha_history": lambda *args: events.append("history"),
                "verify_local_source_preflight": lambda path: events.append("source_preflight"),
                "local_npm_executable": lambda: "npm", "local_node_executable": lambda: "node",
                "PROJECT_ROOT": str(f.root), "PANEL_PYTHON": "/panel/python", "remote_python": remote}
            function = STATIC["deploy_static"]
            with patch.object(function.__globals__["subprocess"], "check_output", side_effect=git), \
                    patch.object(function.__globals__["subprocess"], "run", side_effect=lambda *a, **kw: events.append("build_web")), \
                    patch("runpy.run_path", side_effect=member_source), \
                    patch.dict(function.__globals__, run_same_version_install=execute):
                result = function(repo, BUILD, deploy, ssh_connection, transfer)
            self.assertTrue(result["status"])
            self.assertEqual(events, ["history", "source_preflight", "build_web", "ssh", "readonly_upload_directory", "upload", "stdin_install", "own_upload_removed"])
            self.assertEqual((f.root / "frontend" / HELPER).read_bytes(), f.helper)
            self.assertFalse(list((f.root / "runtime/tmp").glob("scoutops-static-*")))

    def test_large_proof_uses_stdin_and_checks_terminal_status(self):
        for status in (0, 1):
            with self.subTest(status=status):
                sent = io.StringIO()
                sent.channel = types.SimpleNamespace(shutdown_write=lambda: None)
                out = io.BytesIO(b'SCOUTOPS_RESULT={"status":true}\n')
                out.channel = types.SimpleNamespace(recv_exit_status=lambda: status)
                commands = []
                ssh = types.SimpleNamespace(exec_command=lambda command, **kwargs: (commands.append(command) or sent, out, io.BytesIO(b"")))
                source = "#" * 300000
                if status:
                    with self.assertRaisesRegex(RuntimeError, "install_failed"):
                        STATIC["run_same_version_install"](ssh, source, "/panel/python")
                else:
                    self.assertTrue(STATIC["run_same_version_install"](ssh, source, "/panel/python")["status"])
                self.assertEqual(commands, ["/panel/python -B -"])
                self.assertEqual(sent.getvalue(), source)


if __name__ == "__main__":
    unittest.main()
