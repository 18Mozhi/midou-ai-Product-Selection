import hashlib, json, runpy, sys, unittest
from pathlib import Path
ns = runpy.run_path(str(Path(__file__).with_name("test_baota_account_same_version_frontend.py")))
STATIC, BUILD, SHA = ns["STATIC"], ns["BUILD"], ns["SHA"]
HELPER, ASSET = ns["HELPER"], ns["ASSET"]

class HelperStaticTest(unittest.TestCase):
    def fixture(self):
        return ns["SameVersionFrontendTest"]().fixture()

    def perform(self, f, digest):
        return STATIC["install"](f.root, f.upload, SHA(f.upload.read_bytes()), "c" * 40,
                                 BUILD, f.panel, lambda *a, **kw: None, helper_sha=digest)

    def test_digest_pinned_helper_and_new_frontend_leave_runtime_unchanged(self):
        with self.fixture() as f:
            result = self.perform(f, SHA(f.helper))
            self.assertEqual((f.root / "frontend" / HELPER).read_bytes(), f.helper)
            self.assertEqual((f.root / "frontend/index.html").read_bytes(), f.html)
            self.assertEqual((f.root / "config/release.env").read_bytes(), f.release)
            self.assertEqual((f.root / "config/account-release-state.json").read_bytes(), f.state)
            self.assertEqual(SHA(f.backend.read_bytes()), f.proof["backend"]["apps/api/dist/app.js"])
            self.assertEqual(result["helper_sha256"], SHA(f.helper))

    def test_wrong_or_missing_helper_digest_refuses_before_any_file_change(self):
        for digest in [None, "d" * 64, "not-a-digest"]:
            with self.subTest(digest=digest), self.fixture() as f:
                with self.assertRaises(RuntimeError):
                    self.perform(f, digest)
                self.assertEqual((f.root / "frontend/index.html").read_bytes(), b"old index")
                self.assertEqual((f.root / "frontend" / HELPER).read_bytes(), b"old helper")

    def test_source_allowlist_is_exact_and_excludes_runtime_and_arbitrary_extension_files(self):
        accepted = ["apps/web/src/a.vue", "docs/a.md", "tests/unit/a.py", "browser-helper/scoutops-browser-helper/content-bridge.js", "apps/web/public/browser-helper/scoutops-browser-helper.zip"]
        STATIC["validate_static_changes"](accepted)
        for forbidden in ["apps/api/src/a.ts", "apps/crawler/a.py", "browser-helper/other/service-worker.js", "browser-helper/scoutops-browser-helper/extra.js", "apps/web/public/other.zip", "config/release.env"]:
            with self.subTest(forbidden=forbidden), self.assertRaisesRegex(RuntimeError, "non_static"):
                STATIC["validate_static_changes"](accepted + [forbidden])

if __name__ == "__main__":
    if "--observe-helper-release" in sys.argv:
        case = HelperStaticTest()
        with case.fixture() as f:
            try:
                case.perform(f, SHA(f.helper))
                result = "pinned_helper_and_vue_published"
            except TypeError:
                result = "helper_digest_not_supported"
            print(json.dumps({"scope":"local_static_install_fixture", "result":result,
                "helper_updated":(f.root/"frontend"/HELPER).read_bytes()==f.helper,
                "runtime_unchanged":(f.root/"config/release.env").read_bytes()==f.release}))
    else:
        unittest.main()
