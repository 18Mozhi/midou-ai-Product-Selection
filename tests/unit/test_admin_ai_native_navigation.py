import inspect,json,pathlib,runpy,subprocess,sys,unittest
ROOT=pathlib.Path(__file__).resolve().parents[2]
ns=runpy.run_path(str(ROOT/"scripts/baota-admin-ai-navigation.py"))
class NativeAiTests(unittest.TestCase):
 def test_route_has_normal_sidebar_and_existing_superadmin_capability(self):
  routes=json.loads((ROOT/"config/route-catalog.json").read_text(encoding="utf-8"))["routes"]
  route=next(r for r in routes if r["path"]=="/platform-admin/ai-settings")
  self.assertEqual(route["capabilities"],["platform:superadmin"]);self.assertEqual(route["shell"],"platform_admin");self.assertEqual(route["navigation"]["label"],"AI 服务配置")
 def test_frontend_release_never_installs_node_or_calls_restart(self):
  source=inspect.getsource(ns["install_native"])
  self.assertNotIn("restart_project",source);self.assertNotIn("subprocess",source);self.assertNotIn('trend["install"]',source)
  self.assertIn('node_identity(root,ai)',source);self.assertIn('ai["backend_inventory"]',source);self.assertIn('ai["python_identity"]',source);self.assertIn('data["baseline_assets"]',source)
 def test_native_CLI_rejects_migration_before_connection(self):
  p=subprocess.run([sys.executable,"-B",str(ROOT/"scripts/deploy-account-baota.py"),"--ai-settings-navigation-only","--plan-sha256","a"*64],capture_output=True,text=True)
  self.assertEqual(p.returncode,2);self.assertIn("accepts no migration",p.stderr)
 def test_exact_native_surface_allowlist_excludes_collection_and_cookie(self):
  s=(ROOT/"scripts/build-admin-ai-native-frontend.mjs").read_text(encoding="utf-8")
  block=s.split("NATIVE_AI_FILES = new Set([")[1].split("]);",1)[0]
  self.assertNotIn("Collection",block);self.assertNotIn("CredentialAssetCenter",block);self.assertIn("97078d9a42fe3ad019d02c1c48f94cfb0528b32e",s)
 def test_exact_route_append_preserves_old_bytes_and_rejects_drift(self):
  before=(ROOT/"tests/fixtures/admin-ai-native-nginx-before.conf").read_bytes()
  after=ns["append_native_route"](before)
  self.assertTrue(after.startswith(before));self.assertEqual(after[len(before):],ns["NATIVE_ROUTE_BLOCK"])
  self.assertIn(b"location = /platform-admin/ai-settings {",after)
  with self.assertRaises(RuntimeError):ns["append_native_route"](before+b"\n")
  with self.assertRaises(RuntimeError):ns["append_native_route"](after)
 def test_route_change_has_no_force_restart_fallback(self):
  source=inspect.getsource(ns["route_remote"])
  self.assertIn('command([nginx,"-s","reload"])',source)
  self.assertNotIn("pkill",source);self.assertNotIn("restart_project.py",source)
  self.assertIn('master()!=protected["master"]',source)
  self.assertIn('replace(before,metadata)',source)
 def test_new_UI_refuses_old_backend_before_upload(self):
  required={name:"a"*64 for name in ns["UI_BACKEND_FILES"]}
  self.assertEqual(len(required),3)
  ns["verify_ui_backend_contract"](required,required)
  with self.assertRaisesRegex(RuntimeError,"publish_Node_first"):ns["verify_ui_backend_contract"]({name:"b"*64 for name in required},required)
  with self.assertRaisesRegex(RuntimeError,"manifest_invalid"):ns["verify_ui_backend_contract"](required,{"arbitrary.js":"a"*64})
 def test_UI_requires_live_new_API_registration_as_well_as_disk_hashes(self):
  source=inspect.getsource(ns["install_native"])
  self.assertIn('ai-provider-settings/configurations',source)
  self.assertIn('error.code!=401',source)
  self.assertLess(source.index('verify_ui_backend_contract'),source.index('static["install"]'))
if __name__=="__main__":unittest.main()
