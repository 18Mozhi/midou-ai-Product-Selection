import hashlib
import contextlib
import io
import json
import os
import pathlib
import runpy
import shutil
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import types


SCRIPTS = pathlib.Path(__file__).parents[2] / "scripts"
PACKAGE = runpy.run_path(str(SCRIPTS / "account-release-package.py"))
COORD = runpy.run_path(str(SCRIPTS / "baota-account-release-coordinator.py"))
INSTALL = runpy.run_path(str(SCRIPTS / "baota-account-runtime-install.py"))
LOCAL = runpy.run_path(str(SCRIPTS / "deploy-account-baota.py"))
BUILD, PLAN = "a" * 40, "b" * 64
SHA = lambda b: hashlib.sha256(b).hexdigest()
IDENTITY = dict(local_sha=BUILD, remote_sha=BUILD, remote_branch="main", repository="18Mozhi/midou-ai-Product-Selection")
NAMES = ["apps/backend/dist/server.js", "apps/worker/dist/index.js", "package-lock.json",
    "scripts/collection-claim-maintenance.mjs", "scripts/serve-task-cleanup-node-only.mjs",
    "scripts/task-cleanup-node-only-probe.mjs", "scripts/lib/task-cleanup-approved-policy.mjs",
    "scripts/lib/task-rebase-approved-session.mjs", "scripts/lib/task-completed-compatibility.mjs", "scripts/lib/task-completed-approved-session.mjs", "scripts/lib/task-purged-runtime-approved-session.mjs", "scripts/lib/task-complete-definitions.mjs",
    "scripts/lib/task-definition-projection.mjs", "scripts/lib/task-compatibility-runner.mjs", "scripts/lib/task-dba-trigger-coordinator.mjs",
    "scripts/lib/task-dba-credential-connector.mjs",
    "scripts/lib/task-dba-identity.mjs", "scripts/lib/task-dba-capability-preflight.mjs",
    "scripts/run-account-production-cutover.mjs", "scripts/serve-account-production-cutover.mjs",
    "database/migrations/" + PACKAGE["MIGRATION"]]


def operation():
    return dict(protocol="task-cleanup-operation-v1", build_sha=BUILD, pristine_schema={}, schema_sha256="c" * 64,
        changes={"apps/api/dist/result.d.ts": {"before": None, "after": "d" * 64}},
        release_before_sha256="e" * 64, python_hashes={str(i) + ".py": "f" * 64 for i in range(11)},
        python_identity=dict(pid=99, start_ticks=100), sealed_records="20440")


class TaskCleanupNodePackageTest(unittest.TestCase):
    def archive(self, root, extra=None, corrupt=False):
        files = {"backend/" + name: b"fixture bytes" for name in NAMES}
        metadata = PACKAGE["release_metadata"](IDENTITY, "0.1.0", PLAN)
        files["release.env"] = "".join(k + "=" + v + "\n" for k, v in metadata.items()).encode()
        if extra: files[extra] = b"not allowed"
        hashes = {k: SHA(v) for k, v in files.items()}
        if corrupt: hashes["backend/package-lock.json"] = "0" * 64
        manifest = dict(schema=1, build_sha=BUILD, plan_sha256=PLAN, migration=PACKAGE["MIGRATION"],
                        files=hashes, runtime_scope="node_only")
        files["manifest.json"] = json.dumps(manifest).encode()
        archive = root / "node.tar.gz"
        with tarfile.open(archive, "w:gz") as out:
            for name, data in files.items():
                item = tarfile.TarInfo(name); item.size = len(data); out.addfile(item, io.BytesIO(data))
        return archive, manifest

    def test_real_node_archive_roundtrip_cannot_be_used_as_full_runtime_archive(self):
        with tempfile.TemporaryDirectory(prefix="scoutops-node-packet-") as d:
            root = pathlib.Path(d); path, manifest = self.archive(root)
            result = PACKAGE["verify_node_only_archive"](path, BUILD, PLAN)
            self.assertEqual(result["runtime_scope"], "node_only")
            with self.assertRaises(RuntimeError): PACKAGE["verify_account_archive"](path, BUILD, PLAN)
            with tarfile.open(path) as out:
                self.assertTrue(all(n.startswith("backend/") or n in {"release.env", "manifest.json"} for n in out.getnames()))

    def test_other_runtimes_and_bad_hash_are_rejected_before_visit(self):
        for extra in ("frontend/index.html", "python/scoutops_crawler/__main__.py", "backend/.env", "../escape"):
            with self.subTest(extra=extra), tempfile.TemporaryDirectory(prefix="scoutops-node-packet-") as d:
                path, _ = self.archive(pathlib.Path(d), extra=extra); visited = []
                with self.assertRaises(RuntimeError):
                    PACKAGE["verify_node_only_archive"](path, BUILD, PLAN, visit=lambda n, b: visited.append(n))
                self.assertNotIn(extra, visited)
        with tempfile.TemporaryDirectory(prefix="scoutops-node-packet-") as d:
            path, _ = self.archive(pathlib.Path(d), corrupt=True)
            with self.assertRaises(RuntimeError): PACKAGE["verify_node_only_archive"](path, BUILD, PLAN)

    def test_node_producer_does_not_even_require_frontend_or_python_input_trees(self):
        with tempfile.TemporaryDirectory(prefix="scoutops-node-packet-") as d:
            root = pathlib.Path(d).resolve()
            for name in ("package.json", "package-lock.json", *PACKAGE["ASSETS"]):
                file = root / name; file.parent.mkdir(parents=True, exist_ok=True); file.write_text("{}")
            emitted = {"apps/backend": ["server.js"], "apps/worker": ["index.js"]}
            for workspace, names in emitted.items():
                folder = root / workspace; (folder / "dist").mkdir(parents=True)
                (folder / "package.json").write_text("{}")
                for name in names: (folder / "dist" / name).write_text("export {};")
            migrations = root / "database/migrations"; migrations.mkdir(parents=True)
            (migrations / PACKAGE["MIGRATION"]).write_text("fixture SQL, never executed")
            method = PACKAGE["payload_members"]
            with patch.dict(method.__globals__, compiled_dist_files=lambda *a: dict(emitted), script_closure=lambda *a: []):
                result = method(root, "node", node_only=True)
                self.assertTrue(all(n.startswith("backend/") for n in result))
                with self.assertRaises(RuntimeError): method(root, "node")

    def test_operation_and_delta_are_closed_and_exact(self):
        value = operation(); COORD["validate_task_cleanup_operation"](value, BUILD)
        for change in ({"action": "execute"}, {"build_sha": "f" * 40}, {"python_identity": dict(pid=True, start_ticks=100)}):
            with self.assertRaises(RuntimeError): COORD["validate_task_cleanup_operation"](dict(value, **change), BUILD)
        name = next(iter(value["changes"]))
        manifest = {"files": {"backend/" + name: "d" * 64}}
        observed = {"backend_files": {}, "release_sha256": value["release_before_sha256"]}
        LOCAL["assert_task_cleanup_module_delta"](value, manifest, observed)
        observed["backend_files"]["unknown.js"] = "f" * 64
        with self.assertRaises(RuntimeError): LOCAL["assert_task_cleanup_module_delta"](value, manifest, observed)

    def test_cli_requires_explicit_separate_operation_and_approval_before_any_work(self):
        errors = io.StringIO()
        with patch.object(sys, "argv", ["deploy-account-baota.py", "--task-cleanup-node-only"]), contextlib.redirect_stderr(errors):
            with self.assertRaises(SystemExit) as error: LOCAL["main"]()
            self.assertEqual(error.exception.code, 2)
        self.assertIn("exact operation/approval", errors.getvalue())

    def test_actual_entry_checks_old_health_before_upload_and_new_health_after_completion(self):
        for healthy in (False, True):
            with self.subTest(healthy=healthy), tempfile.TemporaryDirectory(prefix="scoutops-cleanup-entry-") as d:
                root = pathlib.Path(d)
                packet, manifest = self.archive(root)
                op = operation()
                name = "apps/worker/dist/index.js"
                op["changes"] = {name: {"before": "f" * 64, "after": manifest["files"]["backend/" + name]}}
                path = root / "operation.json"
                path.write_bytes(json.dumps(op).encode())
                old = "1" * 40
                events = []
                def build(repo, plan, output):
                    shutil.copyfile(packet, output)
                    events.append("local_build")
                    return {"build_sha": BUILD, "runtime_scope": "node_only"}
                observed = {"backend_files": {k[len("backend/"):]: v for k, v in manifest["files"].items() if k.startswith("backend/")},
                    "release_sha256": op["release_before_sha256"]}
                observed["backend_files"][name] = "f" * 64
                def remote(ssh, source, **kwargs):
                    if source == "identity": return {"build_sha": old, "migration_version": PACKAGE["MIGRATION"]}
                    self.assertEqual(source, LOCAL["TASK_CLEANUP_FILE_PROBE"])
                    return observed
                def health(sha):
                    events.append("old_health" if sha == old else "new_health")
                    if sha == old and not healthy: raise RuntimeError("fixture_runtime_degraded")
                    return {"ready": True}
                def execute(command, **kwargs):
                    events.append("coordinator")
                    sent = io.StringIO()
                    sent.channel = types.SimpleNamespace(shutdown_write=lambda: None)
                    out = io.BytesIO(b'SCOUTOPS_RESULT={"status":true}\n')
                    out.channel = types.SimpleNamespace(recv_exit_status=lambda: 0)
                    return sent, out, io.BytesIO()
                @contextlib.contextmanager
                def ssh(config):
                    yield types.SimpleNamespace(exec_command=execute)
                deploy = {"HOST": "192.168.1.220", "PROJECT_ROOT": "/www/wwwroot/ai选品",
                    "CREDENTIAL_TARGET": "ssh@192.168.1.220:22/root", "PANEL_PYTHON": "/panel/python",
                    "remote_python": remote, "production_identity_source": lambda: "identity",
                    "verify_production_sha_history": lambda *a: None, "verify_public": health,
                    "local_node_executable": lambda: "node"}
                def load(path):
                    if str(path).endswith("account-release-package.py"): return {"build_node_only_archive": build, "MIGRATION": PACKAGE["MIGRATION"]}
                    if str(path).endswith("baota-account-release-coordinator.py"): return COORD
                    self.assertTrue(str(path).endswith("deploy-baota.py"))
                    return deploy
                fn = LOCAL["execute_task_cleanup"]
                with patch.object(fn.__globals__["runpy"], "run_path", side_effect=load), patch.dict(fn.__globals__,
                        project_ssh=ssh, transfer_exclusive=lambda *a: events.append("upload"), remote_source=lambda *a: "fixed fixture coordinator",
                        verify_task_cleanup_schema_binding=lambda *a: events.append("schema_gate"),
                        verify_task_cleanup_trigger_capability=lambda *a: events.append("trigger_gate")):
                    if healthy:
                        result = fn(root, old, PLAN, path, SHA(path.read_bytes()), "e" * 64)
                        self.assertTrue(result["status"])
                        self.assertEqual(events, ["schema_gate", "local_build", "trigger_gate", "old_health", "upload", "coordinator", "new_health"])
                    else:
                        with self.assertRaisesRegex(RuntimeError, "fixture_runtime_degraded"):
                            fn(root, old, PLAN, path, SHA(path.read_bytes()), "e" * 64)
                        self.assertEqual(events, ["schema_gate", "local_build", "trigger_gate", "old_health"])

    def test_real_producer_emits_scoped_manifest_and_reopens_node_only_bytes(self):
        with tempfile.TemporaryDirectory(prefix="scoutops-node-packet-") as d:
            root = pathlib.Path(d).resolve(); (root / "package.json").write_text('{"version":"0.1.0"}')
            sources = {}
            for i, name in enumerate(NAMES):
                file = root / (str(i) + ".fixture"); file.write_bytes(b"compiled fixture\r\n")
                sources["backend/" + name] = file
            method = PACKAGE["write_account_archive"]
            calls = []
            def payload(repo, node, **kw): calls.append(kw); return sources
            with patch.dict(method.__globals__, payload_members=payload):
                result = method(root, IDENTITY, PLAN, root / "node.tar.gz", "node", node_only=True)
            self.assertEqual(result["runtime_scope"], "node_only")
            self.assertEqual(calls, [{"node_only": True}])
            with tarfile.open(root / "node.tar.gz") as packet:
                self.assertEqual(packet.extractfile("backend/apps/backend/dist/server.js").read(), b"compiled fixture\n")

    def test_cleanup_refuses_unknown_files_mounts_and_replaced_stage(self):
        for fault in ("extra", "mount", "identity"):
            with self.subTest(fault=fault), tempfile.TemporaryDirectory(prefix="scoutops-node-packet-") as d:
                root = pathlib.Path(d).resolve(); (root / "config").mkdir()
                stage = root / "config" / ("account-release-" + BUILD); stage.mkdir()
                (stage / "release.env").write_bytes(b"public metadata")
                manifest = dict(build_sha=BUILD, runtime_scope="node_only", files={"release.env": SHA(b"public metadata")})
                (stage / "manifest.json").write_text(json.dumps(manifest))
                upload = root / "config" / ("account-upload-" + BUILD + ".tar.gz"); upload.write_bytes(b"private candidate")
                identity = (stage.stat().st_dev, stage.stat().st_ino + (1 if fault == "identity" else 0))
                if fault == "extra": (stage / "not-owned.txt").write_bytes(b"do not delete")
                mount_path = str(stage).replace("\\", r"\134").replace(" ", r"\040")
                mount = "1 2 0:1 / " + mount_path + " rw\n" if fault == "mount" else ""
                method = INSTALL["cleanup_task_cleanup_candidate"]; mode = INSTALL["stat"].S_IMODE
                def adjusted(v): return 0o700 if os.name == "nt" and INSTALL["stat"].S_ISDIR(v) else mode(v)
                with patch.dict(method.__globals__, ROOT=root), patch.object(os, "geteuid", return_value=0, create=True), patch.object(INSTALL["stat"], "S_IMODE", side_effect=adjusted), patch("builtins.open", return_value=io.StringIO(mount)):
                    with self.assertRaises(RuntimeError): method(stage, upload, BUILD, SHA((stage / "manifest.json").read_bytes()), SHA(upload.read_bytes()), identity)
                self.assertTrue(stage.exists()); self.assertTrue(upload.exists())
                self.assertEqual((stage / "release.env").read_bytes(), b"public metadata")

    def test_remote_action_dispatch_cannot_fall_back_to_legacy_full_runtime(self):
        with tempfile.TemporaryDirectory(prefix="scoutops-node-dispatch-") as d:
            root = pathlib.Path(d)
            for name in LOCAL["SOURCES"].values(): (root / name).write_text("")
            coordinator = '''
import contextlib
class BaoTaRelease:
 def __init__(self,args,parts): self.build_sha=args['build'];self.calls=[];self.phase='fixture'
 @contextlib.contextmanager
 def lock(self,**kw):
  assert kw == {'allow_existing':True};self.calls.append('original_project_lock');yield
 def verify_task_cleanup_baseline_journal(self):self.calls.append('baseline_journal')
 def stage_task_cleanup(self):self.calls.append('node_only_stage')
 def prepare_task_cleanup_boundary(self,*a):self.calls.append('boundary')
 def cleanup_task_cleanup(self):return {'status':'node_candidate_removed'}
def validate_task_cleanup_operation(op,build,**kw):
 assert kw == {"allow_rebase":False};return op
def coordinate_task_cleanup_release(steps,*a,**kw):
 assert kw == {'rebase':False};steps.calls.append('approved_cleanup');return {'status':True,'calls':steps.calls}
def coordinate_account_release(*a):raise AssertionError('legacy full release must not run')
'''
            (root / LOCAL["SOURCES"]["coordinator"]).write_text(coordinator)
            args = dict(task_cleanup=True, build=BUILD, operation=operation(), approval_sha="f" * 64)
            output = io.StringIO()
            with contextlib.redirect_stdout(output): exec(LOCAL["remote_source"](root, args), {})
            result = LOCAL["extract_result"](output.getvalue())
            self.assertEqual(result["calls"], ["original_project_lock", "baseline_journal", "node_only_stage", "boundary", "approved_cleanup"])
            self.assertEqual(result["cleanup"]["status"], "node_candidate_removed")

    def test_stage_route_binds_only_node_verifier_and_candidate_inode(self):
        with tempfile.TemporaryDirectory(prefix="scoutops-node-stage-") as d:
            stage = pathlib.Path(d).resolve(); (stage / "manifest.json").write_bytes(b"fixture")
            checked = {"after": {"writers": {"node": 3, "python": 1}, "worker_processes": 1, "node_listener": True},
                "backup_tasks": {"5": False, "12": False}, "panel_methods": {"node_start": True, "node_stop": True}}
            selected = []
            def factory(*args): selected.append(args[-1]); return stage, {"runtime_scope": "node_only"}
            import types
            obj = types.SimpleNamespace(_panel=lambda a: checked, upload="fixture", build_sha=BUILD, plan=PLAN,
                archive_sha="c" * 64, parts={"install": INSTALL, "package": PACKAGE,
                "stage": {"stage_verified_account_runtime": factory}})
            COORD["BaoTaRelease"].stage_task_cleanup(obj)
            self.assertEqual(selected, [PACKAGE["verify_node_only_archive"]])
            self.assertEqual(obj.task_cleanup_stage_identity, (stage.stat().st_dev, stage.stat().st_ino))

    def test_readonly_file_probe_uses_existing_remote_result_protocol(self):
        with tempfile.TemporaryDirectory(prefix="scoutops-node-file-probe-") as d:
            root = pathlib.Path(d).resolve(); (root / "backend/node_modules").mkdir(parents=True)
            (root / "config").mkdir(); (root / "config/release.env").write_bytes(b"public")
            (root / "backend/module.js").write_bytes(b"code")
            (root / "backend/node_modules/ignored").write_bytes(b"dependency")
            source = LOCAL["TASK_CLEANUP_FILE_PROBE"].replace("pathlib.Path('/www/wwwroot/ai选品')", "pathlib.Path(" + repr(root.as_posix()) + ")")
            output = io.StringIO()
            with contextlib.redirect_stdout(output): exec(source, {})
            result = LOCAL["extract_result"](output.getvalue())
            self.assertTrue(result["status"])
            self.assertEqual(result["backend_files"], {"module.js": SHA(b"code")})

    def test_real_unused_candidate_cleanup_preserves_active_roots_and_audit(self):
        with tempfile.TemporaryDirectory(prefix="scoutops-node-packet-") as d:
            root = pathlib.Path(d).resolve(); (root / "config").mkdir()
            upload, manifest = self.archive(root)
            target_upload = root / "config" / ("account-upload-" + BUILD + ".tar.gz"); upload.rename(target_upload)
            stage = root / "config" / ("account-release-" + BUILD); stage.mkdir()
            with tarfile.open(target_upload) as data:
                for item in data:
                    file = stage / item.name; file.parent.mkdir(parents=True, exist_ok=True)
                    file.write_bytes(data.extractfile(item).read())
            for name in ("backend", "python", "frontend", "runtime/evidence"):
                folder = root / name; folder.mkdir(parents=True); (folder / "retained").write_bytes(b"business")
            audit = root / "config/task-cleanup-audit.jsonl"; audit.write_bytes(b"retain audit")
            identity = (stage.stat().st_dev, stage.stat().st_ino)
            method = INSTALL["cleanup_task_cleanup_candidate"]
            mode = INSTALL["stat"].S_IMODE
            def adjusted(v): return 0o700 if os.name == "nt" and INSTALL["stat"].S_ISDIR(v) else mode(v)
            with patch.dict(method.__globals__, ROOT=root), patch.object(os, "geteuid", return_value=0, create=True), patch.object(INSTALL["stat"], "S_IMODE", side_effect=adjusted), patch("builtins.open", return_value=io.StringIO("")):
                result = method(stage, target_upload, BUILD, SHA((stage / "manifest.json").read_bytes()), SHA(target_upload.read_bytes()), identity)
            self.assertEqual(result["status"], "node_candidate_removed")
            self.assertFalse(stage.exists()); self.assertFalse(target_upload.exists())
            self.assertEqual(audit.read_bytes(), b"retain audit")
            self.assertEqual((root / "runtime/evidence/retained").read_bytes(), b"business")


if __name__ == "__main__": unittest.main()
