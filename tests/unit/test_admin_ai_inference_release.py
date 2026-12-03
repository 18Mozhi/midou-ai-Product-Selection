import inspect,pathlib,runpy,subprocess,sys,unittest,tempfile,hashlib,base64
ROOT=pathlib.Path(__file__).resolve().parents[2]
ns=runpy.run_path(str(ROOT/'scripts/baota-admin-ai-inference-release.py'))
class InferenceReleaseTests(unittest.TestCase):
 def test_only_API_module_is_replaced(self):
  self.assertEqual(ns['FILES'],frozenset({'apps/api/dist/ai-provider-routes.js'}));self.assertEqual(set(ns['BEFORE']),set(ns['FILES']))
 def test_all_imports_exist_before_shared_modules_load(self):
  self.assertIn('runpy',ns['publish'].__globals__)
 def test_no_config_directory_creation_chown_or_data_mutation(self):
  source=(ROOT/'scripts/baota-admin-ai-inference-release.py').read_text(encoding='utf-8')
  self.assertNotIn('os.mkdir',source);self.assertNotIn('os.chown',source);self.assertNotIn('store.save',source);self.assertNotIn('.activate(',source)
 def test_existing_configs_are_locked_and_preserved_not_rejected_or_reset(self):
  code=inspect.getsource(ns['run_remote']);self.assertIn('settings_identity()!=saved',code);self.assertNotIn('existing_library_requires_review',code);self.assertIn("private/'ai-provider-settings.configurations.json.lock'",code);self.assertIn("saved=settings_identity()",code)
 def test_unchanged_strict_health_four_zeros_and_one_Node_restart_path(self):
  code=inspect.getsource(ns['run_remote']);self.assertIn('drain.pause();drain.drain();drain.verify_final()',code);self.assertIn("ai['control_health']",code);self.assertNotIn('pre_repair_available',code);self.assertEqual(code.count("node=trend['install']("),1);self.assertIn('python_identity',code)
 def test_exact_existing_private_metadata(self):
  validate=ns['validate_directory_metadata'];validate(1001,1001,0o700,1001,1001)
  for args in [(0,0,0o700,1001,1001),(1001,1001,0o777,1001,1001),(1001,1001,0o700,1001,1001,True)]:
   with self.assertRaises(RuntimeError):validate(*args)
 def test_cli_rejects_db_or_blind_resume_before_connecting(self):
  for extra in [['--plan-sha256','a'*64],['--ai-settings-resume-receipt','unused']]:
   p=subprocess.run([sys.executable,'-B',str(ROOT/'scripts/deploy-account-baota.py'),'--ai-settings-inference',*extra],capture_output=True,text=True);self.assertEqual(p.returncode,2)
 def test_prepare_reopens_exact_API_and_rejects_drift(self):
  fn=ns['prepare'];g=fn.__globals__;prior=g['BEFORE'];sha=lambda b:hashlib.sha256(b).hexdigest()
  try:
   with tempfile.TemporaryDirectory(prefix='scoutops-inference-release-fixture-') as tmp:
    root=pathlib.Path(tmp);name='apps/api/dist/ai-provider-routes.js';p=root/'backend'/name;p.parent.mkdir(parents=True);p.write_bytes(b'baseline');inventory={name:sha(b'baseline')};g['BEFORE']=inventory;package={'backend_before':inventory,'files':{name:{'before':inventory[name],'after':sha(b'changed'),'content':base64.b64encode(b'changed').decode()}}};ai={'backend_inventory':lambda root:dict(inventory)}
    replacements,protected=fn(root,package,lambda path,limit:path.read_bytes(),ai);self.assertEqual(len(replacements),1);self.assertEqual(protected,{})
    p.write_bytes(b'drift')
    with self.assertRaises(RuntimeError):fn(root,package,lambda path,limit:path.read_bytes(),ai)
    p.write_bytes(b'baseline');package['files']['unapproved.js']=package['files'][name]
    with self.assertRaises(RuntimeError):fn(root,package,lambda path,limit:path.read_bytes(),ai)
  finally:g['BEFORE']=prior
