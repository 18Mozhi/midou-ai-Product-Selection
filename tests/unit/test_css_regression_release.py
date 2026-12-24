"""Local, inert fixtures for the exact CSS release boundary; never connects to services."""
import base64
import copy
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]
CSS = runpy.run_path(str(REPO / "scripts/baota-css-regression-release.py"))
TREND = runpy.run_path(str(REPO / "scripts/baota-account-trend-release.py"))
SHA = lambda b: hashlib.sha256(b).hexdigest()


class ReleaseTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.after = {n: CSS["compile_module"](REPO, CSS["FEATURE"], n) for n in CSS["AFTER"]}
        cls.before = {n: CSS["compile_module"](REPO, CSS["PARENT"], n) for n, h in CSS["BEFORE"].items() if h is not None}

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="scoutops-css-release-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        for n in CSS["BEFORE"]:
            p = self.root / "backend" / n
            p.parent.mkdir(parents=True, exist_ok=True)
            if n in self.before:
                p.write_bytes(self.before[n])
        def inventory(root):
            return {p.relative_to(root / "backend").as_posix(): SHA(p.read_bytes()) for p in (root / "backend").rglob("*") if p.is_file()}
        self.ai = {"backend_inventory": inventory}
        self.package = {"backend_before": inventory(self.root), "files": {
            n: {"before": CSS["BEFORE"][n], "after": CSS["AFTER"][n], "content": base64.b64encode(b).decode()} for n, b in self.after.items()}}

    def test_original_and_candidate_compiler_hashes_are_exact(self):
        self.assertEqual(len(CSS["BEFORE"]), 5)
        self.assertEqual(set(CSS["AFTER"]), set(CSS["BEFORE"]))
        for n, b in self.before.items():
            self.assertEqual(SHA(b), CSS["BEFORE"][n])
        for n, b in self.after.items():
            self.assertEqual(SHA(b), CSS["AFTER"][n])

    def test_preflight_is_read_only_and_dependencies_precede_entrypoints(self):
        before = self.ai["backend_inventory"](self.root)
        replacements, protected = CSS["prepare"](self.root, self.package, lambda p, limit: p.read_bytes(), self.ai)
        self.assertEqual(len(replacements), 5)
        self.assertEqual(list(replacements)[-2:], [self.root / "backend" / n for n in list(CSS["BEFORE"])[-2:]])
        self.assertEqual(protected, {})
        self.assertEqual(self.ai["backend_inventory"](self.root), before)
        self.assertFalse(any((self.root / "backend" / n).exists() for n, h in CSS["BEFORE"].items() if h is None))

    def test_extra_module_missing_module_payload_drift_and_hash_drift_reject(self):
        name = next(iter(self.package["files"]))
        for change in ("extra", "missing", "payload", "before", "after"):
            with self.subTest(change=change):
                p = copy.deepcopy(self.package)
                if change == "extra": p["files"]["../outside.js"] = p["files"][name]
                elif change == "missing": del p["files"][name]
                elif change == "payload": p["files"][name]["content"] = base64.b64encode(b"unknown").decode()
                else: p["files"][name][change] = "0" * 64
                with self.assertRaises(RuntimeError):
                    CSS["prepare"](self.root, p, lambda path, limit: path.read_bytes(), self.ai)

    def test_new_module_collision_and_unrelated_inventory_drift_reject(self):
        for n in [next(n for n, h in CSS["BEFORE"].items() if h is None), "unrelated.js"]:
            p = self.root / "backend" / n
            p.write_bytes(b"unknown")
            with self.assertRaises(RuntimeError):
                CSS["prepare"](self.root, self.package, lambda path, limit: path.read_bytes(), self.ai)
            p.unlink()

    def test_every_protected_dimension_and_old_asset_must_stay_intact(self):
        before = {"backend": dict(self.package["backend_before"]), "python": [{"pid": 1, "start_ticks": 2}],
            "env": "env", "release": "release", "index": "index", "stable": {"logo": "logo"}, "assets": {"old": "old"}}
        current = copy.deepcopy(before); current["backend"].update(CSS["AFTER"]); current["index"] = "new-index"; current["assets"]["new"] = "new"
        CSS["verify_snapshot"](current, before, installed=True, index="new-index")
        for key in before:
            with self.subTest(key=key):
                broken = copy.deepcopy(current)
                if key == "assets": broken[key]["old"] = "changed"
                elif key == "backend": broken[key]["unrelated.js"] = "changed"
                else: broken[key] = "changed"
                with self.assertRaises(RuntimeError):
                    CSS["verify_snapshot"](broken, before, installed=True, index="new-index")

    def test_new_scope_cannot_be_combined_with_any_other_installer_action(self):
        options = [{"expected_runtime": "0" * 40}] + [{key: value} for key, value in {
            "expected_module": "x", "encoded": "x", "digest": "x", "scheduler": {}, "rollback": True,
            "report_action": "x", "amazon_modules": {}, "collection": "python_transport", "admin_ai": {},
            "amazon_region": {}, "amazon_intake": {}}.items()]
        for option in options:
            args = dict(root=CSS["ROOT"], expected_runtime=CSS["BASE"], expected_module="", build=CSS["FEATURE"],
                encoded="", digest="", css_regression=self.package)
            args.update(option)
            with self.subTest(option=option), patch.dict(sys.modules, {"fcntl": types.SimpleNamespace()}):
                with self.assertRaisesRegex(RuntimeError, "css_regression_release_scope_invalid"):
                    TREND["install"](**args)

    def test_source_allowlist_does_not_accept_runtime_schema_dependencies_or_1688(self):
        CSS["validate_changes"](["scripts/baota-css-regression-release.py"])
        for name in ["apps/worker/src/index.ts", "apps/crawler/a.py", "config/env.example", "package.json", "database/migrations/change.sql"]:
            with self.assertRaises(RuntimeError): CSS["validate_changes"]([name])
        with self.assertRaises(RuntimeError): CSS["validate_changes"]([])

    def test_cli_rejects_wrong_base_and_migration_arguments_before_ssh(self):
        for args in [["--css-regression-only"], ["--css-regression-only", "--expected-previous-sha", "0" * 40],
            ["--css-regression-only", "--expected-previous-sha", CSS["BASE"], "--plan-sha256", "0" * 64]]:
            result = subprocess.run([sys.executable, "-B", str(REPO / "scripts/deploy-account-baota.py"), *args], capture_output=True, text=True)
            self.assertEqual(result.returncode, 2)
            self.assertIn("CSS regression requires exact runtime base", result.stderr)

    def test_orchestrator_success_and_fail_closed_stage_order(self):
        import tarfile
        for mode in ("success", "wrong_owner", "python_drift", "post_health_failure"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory(prefix="scoutops-css-orchestration-") as directory:
                root = Path(directory)
                for folder in ("backend", "config", "frontend/assets", "runtime/tmp", "runtime/verification"):
                    (root / folder).mkdir(parents=True, exist_ok=True)
                for name in CSS["BEFORE"]:
                    path = root / "backend" / name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    if name in self.before: path.write_bytes(self.before[name])
                for name in ("product_scout.env", "release.env"):
                    (root / "config" / name).write_bytes(b"synthetic-nonsecret-fixture")
                old_index = b"original-index"
                new_index = b'<!doctype html><html><script src="/assets/a-12345678.js"></script></html>'
                (root / "frontend/index.html").write_bytes(old_index)
                (root / "frontend/assets/old-12345678.js").write_bytes(b"old")
                (root / "frontend/favicon.svg").write_bytes(b"original-stable")
                events = []
                observed = {"python": [{"pid": 123, "start_ticks": 45}], "fail_health": False}
                ai = {"backend_inventory": self.ai["backend_inventory"], "NODE": "node-fixture",
                    "python_identity": lambda r: copy.deepcopy(observed["python"])}
                def health(*args):
                    if observed["fail_health"]: raise RuntimeError("synthetic_post_health_failed")
                    return {"status": "available", "services": {"api": "available", "worker": "available"}}
                ai["control_health"] = health
                static = {"STABLE": {"favicon.svg"}}
                static["read_bundle"] = runpy.run_path(str(REPO / "scripts/baota-account-static-release.py"))["read_bundle"]
                class Drain:
                    owner = "synthetic-owner"
                    def __init__(self, r, node): self.samples = []; self.paused = False
                    def pause(self): self.paused = True; events.append("pause")
                    def drain(self):
                        self.samples = [{"counts": {"worker_active": 0}} for _ in range(4)]
                        events.append("four-zero")
                    def verify_final(self):
                        if not self.paused or len(self.samples) != 4: raise AssertionError("drain required")
                    def claim_action(self, action):
                        return {"paused": self.paused, "maintenanceId": "other" if mode == "wrong_owner" else self.owner}
                    def resume_owned(self): self.paused = False; events.append("resume")
                    def verify_active(self, base):
                        if self.paused or base != CSS["BASE"]: raise AssertionError("active identity")
                def install(r, base, ignored, source, encoded, digest, **kwargs):
                    events.append("node-attempt")
                    kwargs["pre_repair_available"]("http://127.0.0.1:4101")
                    replacements, _ = CSS["prepare"](root, kwargs["css_regression"], lambda p, limit: p.read_bytes(), ai)
                    for path, (body, _, _) in replacements.items(): path.write_bytes(body)
                    install.__globals__["MODULE_PHASE"] = "node_restart_returned"
                    events.append("restart:ai选品")
                    if mode == "python_drift": observed["python"][0]["start_ticks"] += 1
                    return {"restarted": "ai选品"}
                install.__globals__["MODULE_PHASE"] = "not_installed"
                def front_install(r, front, digest, source, base, panel, check, **kwargs):
                    self.assertEqual(kwargs["required_node"], CSS["AFTER"])
                    files, _ = static["read_bundle"](front.read_bytes())
                    for name, body in files.items(): (root / "frontend" / name).write_bytes(body)
                    events.append("frontend")
                    observed["fail_health"] = mode == "post_health_failure"
                    check(base, files["index.html"], {})
                    return {"index_sha256": SHA(files["index.html"])}
                static["install"] = front_install
                buffer = io.BytesIO()
                with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
                    for name, body in [("index.html", new_index), ("assets/a-12345678.js", b"new")]:
                        info = tarfile.TarInfo(name); info.size = len(body); tar.addfile(info, io.BytesIO(body))
                body = buffer.getvalue()
                before = CSS["snapshot"](root, ai, static)
                package = {"protocol": "css-regression-v1", "source_sha": "a" * 40,
                    "before": before, "files": self.package["files"],
                    "frontend": base64.b64encode(body).decode(), "frontend_sha256": SHA(body)}
                upload = root / "runtime/tmp/package.json"; upload.write_text(json.dumps(package), encoding="utf-8")
                modules = {"ai": ai, "trend": {"install": install}, "static": static, "drain": {"BaselineClaimDrain": Drain}}
                fake_http = lambda *a, **k: io.BytesIO(b'{"data":{"status":"maintenance","services":{"api":"available","worker":"available"}}}')
                with patch.dict(CSS["run_remote"].__globals__, {"ROOT": str(root), "BEFORE_INDEX": SHA(old_index), "AFTER_INDEX": SHA(new_index)}), patch.dict(sys.modules, {"public": types.ModuleType("public")}), patch("urllib.request.urlopen", fake_http), patch("os.O_NOFOLLOW", getattr(os, "O_NOFOLLOW", 0), create=True), patch("sys.stdout", io.StringIO()):
                    if mode == "success":
                        result = CSS["run_remote"](upload, SHA(upload.read_bytes()), modules)
                        self.assertTrue(result["status"])
                    else:
                        with self.assertRaises(RuntimeError): CSS["run_remote"](upload, SHA(upload.read_bytes()), modules)
                journal = root / "runtime/verification" / ("css-regression-release-" + "a" * 40 + ".jsonl")
                phases = [json.loads(line)["phase"] for line in journal.read_text().splitlines()]
                self.assertEqual(phases[:2], ["prepared", "four_zero_gate_verified"])
                self.assertEqual(phases[-1], "completed" if mode == "success" else "interrupted")
                self.assertEqual(events.count("restart:ai选品"), 0 if mode == "wrong_owner" else 1)
                self.assertFalse(any("python" in event for event in events))
                self.assertEqual(events.index("pause"), 0)
                self.assertFalse(list((root / "runtime/tmp").glob("css-regression-front-*")))
                if mode in ("wrong_owner", "python_drift"): self.assertNotIn("frontend", events)
                if mode == "success":
                    self.assertEqual(events, ["pause", "four-zero", "node-attempt", "restart:ai选品", "resume", "frontend"])
                    self.assertEqual(ai["backend_inventory"](root), {**before["backend"], **CSS["AFTER"]})

    def test_publisher_contains_no_migration_or_python_control(self):
        import ast
        tree = ast.parse((REPO / "scripts/baota-css-regression-release.py").read_text(encoding="utf-8"))
        calls = [ast.unparse(n) for n in ast.walk(tree) if isinstance(n, ast.Call)]
        self.assertFalse(any("mysql" in n.lower() or "query(" in n or "migrat" in n for n in calls))
        self.assertNotIn("restart_project.py", (REPO / "scripts/baota-css-regression-release.py").read_text(encoding="utf-8"))
        installer = ast.parse((REPO / "scripts/baota-account-trend-release.py").read_text(encoding="utf-8"))
        self.assertEqual(sum(1 for n in ast.walk(installer) if isinstance(n, ast.keyword) and n.arg == "css_regression_source"), 1)


if __name__ == "__main__":
    unittest.main()
