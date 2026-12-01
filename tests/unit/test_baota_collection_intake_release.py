import base64
import hashlib
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch
import zlib

ROOT = Path(__file__).resolve().parents[2]
R = runpy.run_path(str(ROOT / "scripts/baota-collection-intake-release.py"))
T = runpy.run_path(str(ROOT / "scripts/baota-account-trend-release.py"))


class IntakeReleaseTest(unittest.TestCase):
    def test_only_five_worker_sources_and_release_support_are_allowed(self):
        names = [n.replace("/dist/", "/src/").removesuffix(".js") + ".ts" for n in R["BASE_HASHES"]]
        self.assertEqual(len(names), 5)
        R["validate_changes"](names)
        for name in ["apps/web/src/components/CredentialAssetCenter.vue", "apps/api/src/server.ts",
                     "apps/crawler/scoutops_crawler/main.py", "config/env.example", "package-lock.json"]:
            with self.subTest(name=name), self.assertRaisesRegex(RuntimeError, "unrelated_or_missing_change"):
                R["validate_changes"](names + [name])
        with self.assertRaisesRegex(RuntimeError, "unrelated_or_missing_change"):
            R["validate_changes"](names[:-1])

    def prepared(self, mutate=None, error=None):
        with tempfile.TemporaryDirectory(prefix="scoutops-intake-release-unit-") as tmp:
            root = Path(tmp)
            baseline, protected, manifest = {}, {}, {}
            for name in R["BASE_HASHES"]:
                before, after = ("before:" + name).encode(), ("after:" + name).encode()
                p = root / "backend" / name
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(before)
                baseline[name] = hashlib.sha256(before).hexdigest()
                manifest[name] = (baseline[name], base64.b64encode(zlib.compress(after)).decode(), hashlib.sha256(after).hexdigest())
            p = root / "python/scoutops_crawler/public_http.py"
            p.parent.mkdir(parents=True)
            p.write_bytes(b"protected-python")
            protected["python/scoutops_crawler/public_http.py"] = hashlib.sha256(p.read_bytes()).hexdigest()
            if mutate:
                mutate(root, manifest)
            with patch.dict(R["prepare"].__globals__, BASE_HASHES=baseline, PROTECTED_HASHES=protected):
                if error:
                    with self.assertRaisesRegex(RuntimeError, error):
                        R["prepare"](root, manifest, lambda p, limit: p.read_bytes())
                else:
                    changes, untouched = R["prepare"](root, manifest, lambda p, limit: p.read_bytes())
                    self.assertEqual(len(changes), 5)
                    self.assertEqual(len(untouched), 1)

    def test_exact_payload_prepares_only_five_modules(self):
        self.prepared()

    def test_foreign_manifest_path_is_rejected(self):
        self.prepared(lambda r, m: m.update({"../python/evil.py": next(iter(m.values()))}), "manifest_changed")

    def test_live_byte_drift_is_rejected(self):
        self.prepared(lambda r, m: (r / "backend" / next(iter(m))).write_bytes(b"foreign"), "live_module_drift")

    def test_python_drift_is_rejected_not_overwritten(self):
        self.prepared(lambda r, m: (r / "python/scoutops_crawler/public_http.py").write_bytes(b"foreign"), "protected_module_drift")

    def test_false_candidate_digest_is_rejected(self):
        def mutate(root, manifest):
            name = next(iter(manifest))
            before, payload, after = manifest[name]
            manifest[name] = before, payload, "0" * 64
        self.prepared(mutate, "payload_invalid")

    def test_explicit_intake_action_does_not_enter_cookie_or_other_recipes(self):
        seen = []
        with patch.dict(T["prepare_amazon"].__globals__, prepare_collection_intake=lambda *args: seen.append(args) or "owned"):
            self.assertEqual(T["prepare_amazon"]("root", "manifest", "read", "intake_switch"), "owned")
        self.assertEqual(seen, [("root", "manifest", "read")])

    def test_startup_orphan_preflight_is_required_before_remote_install(self):
        source = (ROOT / "scripts/baota-collection-intake-release.py").read_text(encoding="utf-8")
        self.assertLess(source.index('counts = coordinator["probe_standalone_crawler"]'),
                        source.index('return protocol["execute_remote"]'))
        self.assertIn('coordinator["require_drained_crawler"](counts)', source)
        coordinator = runpy.run_path(str(ROOT / "scripts/deploy-account-baota.py"))
        for counts in [{"running": 1, "leases": 0}, {"running": 0, "leases": 1}]:
            with self.subTest(counts=counts), self.assertRaisesRegex(RuntimeError, "not_drained"):
                coordinator["require_drained_crawler"](counts)
        coordinator["require_drained_crawler"]({"running": 0, "leases": 0})

    def test_wrong_baseline_arguments_fail_before_any_ssh(self):
        with self.assertRaisesRegex(RuntimeError, "baseline_argument_mismatch"):
            R["publish"](ROOT, "wrong", "wrong", {}, None)


if __name__ == "__main__":
    unittest.main()
