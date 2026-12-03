import inspect,pathlib,runpy,subprocess,sys,unittest,tempfile,hashlib,base64
ROOT=pathlib.Path(__file__).resolve().parents[2]
ns=runpy.run_path(str(ROOT/'scripts/baota-admin-ai-configurations-release.py'))
class NamedConfigurationReleaseTests(unittest.TestCase):
 def test_exact_modules_never_worker_or_python(self):
  self.assertEqual(ns['FILES'],frozenset({'apps/api/dist/ai-provider-routes.js','packages/credentials/dist/ai-provider-settings.js','packages/credentials/dist/ai-provider-settings.d.ts'}))
 def test_private_directory_only_accepts_exact_nonroot_runtime_owner_and_0700(self):
  validate=ns['validate_directory_metadata'];validate(1001,1001,0o700,1001,1001)
  for args in [(0,1001,0o700,1001,1001),(1001,1001,0o750,1001,1001),(1001,1001,0o777,1001,1001),(0,0,0o700,0,0),(1001,1001,0o700,1001,1001,True)]:
   with self.assertRaises(RuntimeError):validate(*args)
 def test_no_recursive_chmod_or_existing_data_migration(self):
  code=inspect.getsource(ns['ensure_ai_directory']);self.assertIn('legacy_data_or_lock_requires_review',code);self.assertIn('os.mkdir(path,0o700)',code);self.assertNotIn('chmod',code);self.assertNotIn('unlink',code);self.assertNotIn('replace',code)
 def test_four_zero_and_strict_health_before_single_node_restart_path(self):
  code=inspect.getsource(ns['run_remote']);self.assertIn('drain.pause();drain.drain();drain.verify_final()',code);self.assertIn("ai['control_health']",code);self.assertEqual(code.count("node=trend['install']("),1);self.assertNotIn('pre_repair_available',code);self.assertIn("python_identity",code);self.assertNotIn('restart_project',code)
 def test_real_config_files_not_touched_and_unknown_results_not_retried(self):
  code=inspect.getsource(ns['run_remote']);self.assertIn('existing_library_requires_review',code);self.assertIn('settings_identity()!=saved',code);self.assertIn('parent_permissions_unchanged',code)
  self.assertNotIn('registry.save',code);self.assertNotIn('activate(',code);self.assertIn('no_blind_retry',inspect.getsource(ns['publish']))
 def test_CLI_rejects_database_or_resume_parameters_before_connection(self):
  for args in [['--plan-sha256','a'*64],['--ai-settings-resume-receipt','unused']]:
   p=subprocess.run([sys.executable,'-B',str(ROOT/'scripts/deploy-account-baota.py'),'--ai-settings-configurations',*args],capture_output=True,text=True);self.assertEqual(p.returncode,2)
 def test_production_default_is_dedicated_and_legacy_data_blocks(self):
  code=(ROOT/'packages/credentials/src/ai-provider-settings.ts').read_text(encoding='utf-8');self.assertIn('/config/ai-provider/ai-provider-settings.json',code);self.assertIn('ai_settings_legacy_location_requires_migration',code)

 def test_prepare_reopens_exact_three_files_and_rejects_drift_or_payload_changes(self):
  prepare=ns['prepare'];g=prepare.__globals__;prior=g['BEFORE'];sha=lambda b:hashlib.sha256(b).hexdigest()
  try:
   with tempfile.TemporaryDirectory(prefix='scoutops-ai-release-fixture-') as tmp:
    root=pathlib.Path(tmp);inventory={};files={}
    for name in ns['FILES']:
     path=root/'backend'/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(b'baseline');inventory[name]=sha(b'baseline');files[name]={'before':inventory[name],'after':sha(b'modified'),'content':base64.b64encode(b'modified').decode()}
    g['BEFORE']=dict(inventory);package={'files':files,'backend_before':inventory};ai={'backend_inventory':lambda root:dict(inventory)}
    replacements,protected=prepare(root,package,lambda p,limit:p.read_bytes(),ai);self.assertEqual(len(replacements),3);self.assertEqual(protected,{})
    name=next(iter(files));(root/'backend'/name).write_bytes(b'drift')
    with self.assertRaises(RuntimeError):prepare(root,package,lambda p,limit:p.read_bytes(),ai)
    (root/'backend'/name).write_bytes(b'baseline');files[name]['content']=base64.b64encode(b'unknown').decode()
    with self.assertRaises(RuntimeError):prepare(root,package,lambda p,limit:p.read_bytes(),ai)
  finally:g['BEFORE']=prior

 def test_publisher_imports_runpy_before_loading_shared_release_modules(self):
  self.assertIn('runpy',ns['publish'].__globals__)
  self.assertTrue(callable(ns['publish'].__globals__['runpy'].run_path))
