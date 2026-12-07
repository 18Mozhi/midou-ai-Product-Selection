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
INSTALL = runpy.run_path(os.environ.get("SCOUTOPS_NODE_INSTALL_SOURCE") or str(SCRIPTS / "baota-account-runtime-install.py"))
COORD = runpy.run_path(str(SCRIPTS / "baota-account-release-coordinator.py"))
install = INSTALL["install_task_cleanup_node_only"]
sha = lambda b: hashlib.sha256(b).hexdigest()
BUILD = "a" * 40
REL = "apps/api/dist/collection-source.js"


class NodeOnlyInstallTest(unittest.TestCase):
    def fixture(self, root, *, new=False):
        stage = root / "config" / ("account-release-" + BUILD)
        for name in ("config", "backend", "python", "frontend", "runtime/evidence"):
            (root / name).mkdir(parents=True, exist_ok=True)
        stage.mkdir(mode=0o700)
        live, incoming = root / "backend" / REL, stage / "backend" / REL
        live.parent.mkdir(parents=True, exist_ok=True)
        incoming.parent.mkdir(parents=True, exist_ok=True)
        if not new:
            live.write_bytes(b"old\n")
        incoming.write_bytes(b"new\n")
        for name in ("python/main.py", "frontend/index.html", "runtime/evidence/retained", "config/release.env"):
            (root / name).write_bytes(b"untouched")
        manifest = {"build_sha": BUILD, "files": {"backend/" + REL: sha(incoming.read_bytes())}}
        (stage / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        return stage, {REL: {"before": None if new else sha(live.read_bytes()), "after": sha(incoming.read_bytes())}}, sha((stage / "manifest.json").read_bytes())

    def execute(self, root, stage, changes, manifest, fence):
        # Explicit per-platform staging-mode read; all actual path/file/SHA/rename
        # operations are real. Linux naturally has chmod700; Windows does not.
        mode = install.__globals__["stat"].S_IMODE
        def adjusted_mode(value):
            if os.name == "nt": return 0o700 if INSTALL["stat"].S_ISDIR(value) else 0o644
            return mode(value)
        with patch.dict(install.__globals__, ROOT=root, check_mounts=lambda _: None), patch.object(os, "geteuid", return_value=0, create=True), patch.object(install.__globals__["stat"], "S_IMODE", side_effect=adjusted_mode):
            return install(stage, BUILD, changes, manifest, fence)

    def test_readonly_preflight_pins_native_www_only_and_never_changes_bytes(self):
        import sys
        for fault in (None, "wrong_uid", "private_owner", "writable_parent", "foreign_unchanged_directory"):
            with tempfile.TemporaryDirectory(prefix="scoutops-owner-preflight-") as temporary:
                root=pathlib.Path(temporary).resolve();stage,changes,manifest=self.fixture(root)
                (root/"backend/unchanged").mkdir()
                method=INSTALL["preflight_task_cleanup_node_install"];real=INSTALL["canonical_directory"]
                def metadata(path):
                    st=real(path)
                    uid=1001 if path==root/"backend" or (fault=="private_owner" and path==root/"config") else 0
                    if fault=="foreign_unchanged_directory" and path==root/"backend/unchanged":uid=666
                    return types.SimpleNamespace(st_dev=st.st_dev,st_uid=uid,st_gid=1001 if uid else 0,st_mode=0o40777 if fault=="writable_parent" and path==root/"backend" else 0o40700)
                owner=dict(user="www",uid=666 if fault=="wrong_uid" else 1001,gid=1001)
                fakepwd=types.SimpleNamespace(getpwnam=lambda name:types.SimpleNamespace(pw_name=name,pw_uid=1001,pw_gid=1001))
                fakegrp=types.SimpleNamespace(getgrnam=lambda name:types.SimpleNamespace(gr_name=name,gr_gid=1001))
                with patch.dict(method.__globals__,ROOT=root,canonical_directory=metadata,check_mounts=lambda _:None), patch.object(os,"geteuid",return_value=0,create=True), patch.dict(sys.modules,pwd=fakepwd,grp=fakegrp):
                    with self.assertRaisesRegex(RuntimeError,"directory_untrusted"):
                        method(stage,BUILD,changes,manifest,lambda:None)
                    if fault:
                        with self.assertRaises(RuntimeError):method(stage,BUILD,changes,manifest,lambda:None,owner)
                    else:
                        mode=INSTALL["stat"].S_IMODE
                        with patch.object(INSTALL["stat"],"S_IMODE",side_effect=lambda value:(0o700 if INSTALL["stat"].S_ISDIR(value) else 0o644) if os.name=="nt" else mode(value)):
                            result=method(stage,BUILD,changes,manifest,lambda:None,owner)
                        self.assertEqual(result,{"status":"node_install_preflight_verified","files":1,"writes":0})
                self.assertEqual((root/"backend"/REL).read_bytes(),b"old\n")
                self.assertEqual((stage/"backend"/REL).read_bytes(),b"new\n")
                self.assertFalse((root/"config"/("task-node-install-"+BUILD+".jsonl")).exists())

    def test_real_overlay_and_new_module_preserve_other_surfaces(self):
        for new in (False, True):
            with self.subTest(new=new), tempfile.TemporaryDirectory(prefix="scoutops-node-overlay-") as d:
                root = pathlib.Path(d).resolve()
                stage, changes, manifest = self.fixture(root, new=new)
                calls = []
                result = self.execute(root, stage, changes, manifest, lambda: calls.append("same-session-fence"))
                self.assertEqual(result["status"], "node_modules_installed")
                self.assertTrue(result["requires_activation_identity"])
                self.assertEqual(calls, ["same-session-fence"] * 2)
                self.assertEqual((root / "backend" / REL).read_bytes(), b"new\n")
                self.assertFalse((stage / "backend" / REL).exists())
                for name in ("python/main.py", "frontend/index.html", "runtime/evidence/retained", "config/release.env"):
                    self.assertEqual((root / name).read_bytes(), b"untouched")
                journal = root / "config" / ("task-node-install-" + BUILD + ".jsonl")
                rows = [json.loads(x) for x in journal.read_text().splitlines()]
                self.assertEqual([x["phase"] for x in rows], ["prepared", "replace_intent", "replaced", "installed"])
                self.assertNotIn("old", journal.read_text())

    def test_emitted_declaration_is_a_node_package_file_not_typescript_source(self):
        with patch.dict(globals(), REL="apps/api/dist/collection-source.d.ts"):
            with tempfile.TemporaryDirectory(prefix="scoutops-node-overlay-") as d:
                root = pathlib.Path(d).resolve(); stage, changes, manifest = self.fixture(root)
                self.execute(root, stage, changes, manifest, lambda: None)
                self.assertEqual((root / "backend" / REL).read_bytes(), b"new\n")

    def test_only_three_observed_public_assets_not_runtime_environment_are_allowed(self):
        assets = INSTALL["TASK_CLEANUP_PUBLIC_ASSETS"]
        self.assertEqual(assets, COORD["TASK_CLEANUP_PUBLIC_ASSETS"])
        self.assertEqual(assets, {"config/route-catalog.json", "config/env.example", "docs/openapi.yaml"})
        for name in assets:
            with self.subTest(name=name), patch.dict(globals(), REL=name):
                with tempfile.TemporaryDirectory(prefix="scoutops-node-overlay-") as d:
                    root = pathlib.Path(d).resolve(); stage, changes, manifest = self.fixture(root)
                    self.execute(root, stage, changes, manifest, lambda: None)
                    self.assertEqual((root / "backend" / REL).read_bytes(), b"new\n")
        for name in ("config/product_scout.env", "config/release.env", "package-lock.json", "config/unapproved.json"):
            with self.subTest(name=name), patch.dict(globals(), REL=name):
                with tempfile.TemporaryDirectory(prefix="scoutops-node-overlay-") as d:
                    root = pathlib.Path(d).resolve(); stage, changes, manifest = self.fixture(root)
                    with self.assertRaisesRegex(RuntimeError, "path_invalid"):
                        self.execute(root, stage, changes, manifest, self.fail)

    def test_fence_failure_leaves_bytes_and_stops_without_restarting(self):
        with tempfile.TemporaryDirectory(prefix="scoutops-node-overlay-") as d:
            root = pathlib.Path(d).resolve(); stage, changes, manifest = self.fixture(root)
            def fence(): raise RuntimeError("task_cleanup_busy")
            with self.assertRaisesRegex(RuntimeError, "task_cleanup_busy"):
                self.execute(root, stage, changes, manifest, fence)
            self.assertEqual((root / "backend" / REL).read_bytes(), b"old\n")

    def test_drift_and_non_node_paths_refused_before_mutation(self):
        for fault in ("live", "incoming", "manifest", "outside", "parent", "collision"):
            with self.subTest(fault=fault), tempfile.TemporaryDirectory(prefix="scoutops-node-overlay-") as d:
                root = pathlib.Path(d).resolve(); stage, changes, manifest = self.fixture(root)
                if fault == "live": (root / "backend" / REL).write_bytes(b"drift")
                if fault == "incoming": (stage / "backend" / REL).write_bytes(b"drift")
                if fault == "manifest": manifest = "f" * 64
                if fault == "outside": changes = {"../python/main.py": changes[REL]}
                if fault == "parent": changes = {"apps/api/dist/../secret.js": changes[REL]}
                if fault == "collision": changes[REL]["before"] = None
                with self.assertRaises(RuntimeError):
                    self.execute(root, stage, changes, manifest, self.fail)
                self.assertEqual((root / "python/main.py").read_bytes(), b"untouched")

    def test_coordinator_requires_dedicated_session_and_uses_its_fence(self):
        method = COORD["BaoTaRelease"].install_task_cleanup_node_only
        identity = {"python_identity": {"pid": 1, "start_ticks": 2}, "pause_owner": "owner"}
        calls = []
        def delegated(stage, build, changes, digest, fence):
            fence(); return "installed"
        obj = types.SimpleNamespace(task_cleanup_boundary=types.SimpleNamespace(identity=identity),
            claim_drain=types.SimpleNamespace(pause_attempted=True), stage_path="stage", build_sha=BUILD,
            parts={"install": {"install_task_cleanup_node_only": delegated}})
        with self.assertRaisesRegex(RuntimeError, "session_required"):
            method(obj, types.SimpleNamespace(fence=lambda: None), {}, "")
        session = types.SimpleNamespace(kind="task_cleanup_node_only", task_cleanup_fence=calls.append)
        self.assertEqual(method(obj, session, {}, ""), "installed")
        self.assertEqual(calls, [identity])

    def test_partial_group_is_not_replayed_or_activated(self):
        with tempfile.TemporaryDirectory(prefix="scoutops-node-overlay-") as d:
            root = pathlib.Path(d).resolve(); stage, changes, digest = self.fixture(root)
            other = "apps/api/dist/z-second.js"
            (root / "backend" / other).write_bytes(b"old\n")
            (stage / "backend" / other).write_bytes(b"new\n")
            changes[other] = dict(changes[REL])
            manifest = json.loads((stage / "manifest.json").read_text())
            manifest["files"]["backend/" + other] = changes[other]["after"]
            (stage / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            digest = sha((stage / "manifest.json").read_bytes())
            calls = []
            def fence():
                calls.append(1)
                if len(calls) == 2: raise RuntimeError("task_cleanup_identity_changed")
            with self.assertRaisesRegex(RuntimeError, "identity_changed"):
                self.execute(root, stage, changes, digest, fence)
            self.assertEqual((root / "backend" / REL).read_bytes(), b"new\n")
            self.assertEqual((root / "backend" / other).read_bytes(), b"old\n")
            with self.assertRaises((RuntimeError, FileNotFoundError)):
                self.execute(root, stage, changes, digest, self.fail)
            journal = (root / "config" / ("task-node-install-" + BUILD + ".jsonl")).read_text()
            self.assertNotIn('"phase": "installed"', journal)


def observe_owner():
    import sys, inspect
    fixture=NodeOnlyInstallTest()
    with tempfile.TemporaryDirectory(prefix="scoutops-owner-observe-") as temporary:
        root=pathlib.Path(temporary).resolve();stage,changes,manifest=fixture.fixture(root)
        real=INSTALL["canonical_directory"];mode=INSTALL["stat"].S_IMODE
        def metadata(path):
            info=real(path);live=path==root/"backend" or root/"backend" in path.parents
            return types.SimpleNamespace(st_dev=info.st_dev,st_uid=1001 if live else 0,st_gid=1001 if live else 0,st_mode=0o40700)
        fakepwd=types.SimpleNamespace(getpwnam=lambda name:types.SimpleNamespace(pw_name=name,pw_uid=1001,pw_gid=1001))
        fakegrp=types.SimpleNamespace(getgrnam=lambda name:types.SimpleNamespace(gr_name=name,gr_gid=1001))
        with patch.dict(install.__globals__,ROOT=root,canonical_directory=metadata,check_mounts=lambda _:None),patch.object(os,"geteuid",return_value=0,create=True),patch.dict(sys.modules,pwd=fakepwd,grp=fakegrp),patch.object(INSTALL["stat"],"S_IMODE",side_effect=lambda value:(0o700 if INSTALL["stat"].S_ISDIR(value) else 0o644) if os.name=="nt" else mode(value)):
            options={"live_owner":dict(user="www",uid=1001,gid=1001)} if "live_owner" in inspect.signature(install).parameters else {}
            try:result=install(stage,BUILD,changes,manifest,lambda:None,**options)["status"]
            except RuntimeError as error:result=str(error)
        observed=dict(scope="local_pinned_owner_install_model",result=result,live_bytes=(root/"backend"/REL).read_text().strip(),can_publish=False)
    print(json.dumps(observed))

if __name__ == "__main__":
    import sys
    if "--observe-owner" in sys.argv: observe_owner()
    else: unittest.main()
