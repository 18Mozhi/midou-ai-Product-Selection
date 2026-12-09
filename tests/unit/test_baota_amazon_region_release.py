"""Offline tests: no SSH, database, browser account or production writes."""
import base64
import copy
import hashlib
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
NS = runpy.run_path(str(ROOT / 'scripts/baota-amazon-region-release.py'))
sha = lambda b: hashlib.sha256(b).hexdigest()


class RegionReleaseTests(unittest.TestCase):
    def test_postal_only_preserves_secret_and_unrelated_bytes(self):
        rewrite = NS['rewrite_postal']
        for line in (b'AMAZON_PUBLIC_DELIVERY_POSTAL_CODE=94404', b"export AMAZON_PUBLIC_DELIVERY_POSTAL_CODE='94404'", b'AMAZON_PUBLIC_DELIVERY_POSTAL_CODE="10001"'):
            original = b'# fixture\r\nTOKEN=synthetic-not-a-real-secret\r\n' + line + b'\r\nOTHER=yes\r\n'
            self.assertEqual(rewrite(original), original.replace(line, b'AMAZON_PUBLIC_DELIVERY_POSTAL_CODE=10001'))
        self.assertEqual(rewrite(b'OTHER=yes'), b'OTHER=yes\nAMAZON_PUBLIC_DELIVERY_POSTAL_CODE=10001\n')
        self.assertEqual(rewrite(b'OTHER=yes\n'), b'OTHER=yes\nAMAZON_PUBLIC_DELIVERY_POSTAL_CODE=10001\n')

    def test_postal_rejects_duplicate_unreviewed_empty_and_oversize(self):
        for body in (b'AMAZON_PUBLIC_DELIVERY_POSTAL_CODE=90210\n', b'AMAZON_PUBLIC_DELIVERY_POSTAL_CODE=10001\nAMAZON_PUBLIC_DELIVERY_POSTAL_CODE=94404\n', b'', b'x'*131073):
            with self.assertRaises(RuntimeError):
                NS['rewrite_postal'](body)

    def fixture(self, root):
        inventory, files = {}, {}
        for n in NS['FILES']:
            old = ('synthetic baseline ' + n).encode()
            new = ('synthetic candidate ' + n).encode()
            p = root / 'backend' / n
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(old)
            inventory[n] = sha(old)
            files[n] = dict(before=sha(old), after=sha(new), content=base64.b64encode(new).decode())
        env = root / 'config/product_scout.env'
        env.parent.mkdir(parents=True)
        env.write_bytes(b'PRIVATE=synthetic\n')
        package = dict(protocol='amazon-region-v1', runtime_base=NS['BASE'], postal='10001', source_sha='a'*40, files=files,
                       backend_before=inventory, env_before_sha256=sha(env.read_bytes()))
        return package, {'backend_inventory': lambda _: dict(inventory)}

    def test_prepare_exact_modules_env_and_full_inventory(self):
        prepare = NS['prepare']
        previous = prepare.__globals__['BEFORE']
        with tempfile.TemporaryDirectory(prefix='scoutops-region-unit-') as t:
            root = Path(t).resolve()
            p, ai = self.fixture(root)
            prepare.__globals__['BEFORE'] = p['backend_before']
            try:
                replacements, protected = prepare(root, p, lambda x, _: x.read_bytes(), ai)
                self.assertEqual(len(replacements), 6)
                self.assertEqual(protected[root / 'config/product_scout.env'], b'PRIVATE=synthetic\nAMAZON_PUBLIC_DELIVERY_POSTAL_CODE=10001\n')
                self.assertEqual((root / 'config/product_scout.env').read_bytes(), b'PRIVATE=synthetic\n')
                for mutation in ('extra', 'drift', 'postal', 'digest', 'noop', 'env'):
                    bad = copy.deepcopy(p)
                    if mutation == 'extra': bad['files']['foreign.js'] = {}
                    if mutation == 'drift': bad['backend_before']['foreign.js'] = 'b'*64
                    if mutation == 'postal': bad['postal'] = '94404'
                    if mutation == 'digest': bad['files'][NS['ENGINE']]['after'] = 'b'*64
                    if mutation == 'noop':
                        old = (root/'backend'/NS['ENGINE']).read_bytes()
                        bad['files'][NS['ENGINE']].update(content=base64.b64encode(old).decode(), after=sha(old))
                    if mutation == 'env': bad['env_before_sha256'] = 'c'*64
                    with self.subTest(mutation=mutation), self.assertRaises(RuntimeError):
                        prepare(root, bad, lambda x, _: x.read_bytes(), ai)
            finally:
                prepare.__globals__['BEFORE'] = previous

    def test_hardlinked_module_rejected(self):
        import os
        prepare = NS['prepare']; previous = prepare.__globals__['BEFORE']
        with tempfile.TemporaryDirectory(prefix='scoutops-region-unit-') as t:
            root=Path(t).resolve(); p,ai=self.fixture(root)
            prepare.__globals__['BEFORE']=p['backend_before']
            try:
                os.link(root/'backend'/NS['ENGINE'], root/'hardlink')
                with self.assertRaisesRegex(RuntimeError, 'path_unsafe'):
                    prepare(root,p,lambda x,_:x.read_bytes(),ai)
            finally: prepare.__globals__['BEFORE']=previous

    def test_source_scope(self):
        names=['packages/config/src/index.ts','packages/playwright-crawler/src/amazon-administrator-session.ts']
        NS['validate_changes'](names+['docs/amazon-region-release.md','tests/unit/test_baota_amazon_region_release.py'])
        for n in ('apps/worker/src/index.ts','apps/crawler/main.py','config/private.env','packages/database/src/index.ts'):
            with self.assertRaises(RuntimeError): NS['validate_changes'](names+[n])

    def test_cli_exposes_mode_and_rejects_before_connection(self):
        base=[sys.executable,'-B',str(ROOT/'scripts/deploy-account-baota.py')]
        result=subprocess.run(base+['--help'],capture_output=True,text=True)
        self.assertEqual(result.returncode,0)
        self.assertIn('--amazon-region-only',result.stdout)
        for args in (['--amazon-region-only'],['--amazon-region-only','--expected-previous-sha',NS['BASE'],'--expected-module-sha256',NS['BEFORE'][NS['ENGINE']],'--frontend-only']):
            result=subprocess.run(base+args,capture_output=True,text=True)
            self.assertEqual(result.returncode,2)
            self.assertNotIn('Traceback', result.stderr)

    def test_remote_orchestrator_order_and_scope(self):
        from unittest.mock import Mock, patch
        import io, contextlib, json, os
        run=NS['run_remote']; g=run.__globals__
        previous={k:g[k] for k in ('ROOT','BEFORE')}
        old_public=sys.modules.get('public')
        sys.modules['public']=Mock()
        with tempfile.TemporaryDirectory(prefix='scoutops-region-unit-') as t:
            root=Path(t).resolve(); package,ai=self.fixture(root)
            g['ROOT']=str(root);g['BEFORE']=package['backend_before']
            for name,body in [('frontend/index.html',b'old index'),('frontend/assets/old.js',b'old asset'),('config/release.env',b'baseline'),('runtime/tmp/.keep',b'fixture'),('runtime/verification/.keep',b'fixture')]:
                path=root/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(body)
            calls=[]
            ai.update(control_health=lambda *a: calls.append('health'), python_identity=lambda r: [123], NODE='fake-node')
            # Inventory remains a real readback, not an expected-value stub.
            ai['backend_inventory']=lambda r: {n:sha((r/'backend'/n).read_bytes()) for n in package['backend_before']}
            static={'STABLE':set(),'read_bundle':lambda b:None}
            before=NS['snapshot'](root,ai,static)
            package.update(before=before,frontend=base64.b64encode(b'frontend').decode(),frontend_sha256=sha(b'frontend'))
            upload=root/'runtime/tmp/release.json';upload.write_text(json.dumps(package),encoding='utf-8')
            drain=Mock(owner='synthetic-owner',samples=[{'counts':'synthetic zeros'}])
            for name in ('pause','drain','verify_final','resume_owned','verify_active'):
                getattr(drain,name).side_effect=lambda *a,n=name:calls.append(n)
            def install(*args,**kwargs):
                calls.append('install')
                replacements,_=install.__globals__['prepare_amazon_region'](root,kwargs['amazon_region'],lambda x,_:x.read_bytes())
                for path,(body,_,_) in replacements.items():path.write_bytes(body)
                return {'status':True,'restarted':'ai选品'}
            def front(*args,**kwargs):
                calls.append('frontend');args[6](NS['BASE'])
                (root/'frontend/index.html').write_bytes(b'new index')
                args[6](NS['BASE'],b'new index',{})
                return {'status':True}
            static['install']=front
            try:
                with contextlib.redirect_stdout(io.StringIO()), patch.object(os, "O_NOFOLLOW", getattr(os,"O_NOFOLLOW",0), create=True):
                    receipt=run(upload,sha(upload.read_bytes()),{'ai':ai,'trend':{'install':install},'drain':{'BaselineClaimDrain':lambda *a:drain},'static':static})
                self.assertTrue(receipt['status'])
                self.assertEqual([x for x in calls if x!='health'],['pause','drain','verify_final','install','resume_owned','verify_active','frontend'])
                self.assertEqual((root/'frontend/assets/old.js').read_bytes(),b'old asset')
                self.assertFalse((root/('runtime/tmp/amazon-region-front-'+package['source_sha']+'.tar.gz')).exists())
                self.assertFalse(receipt['formal_amazon_health_verified'])
            finally:
                g.update(previous)
                install.__globals__.pop('prepare_amazon_region',None)
                if old_public is None:sys.modules.pop('public',None)
                else:sys.modules['public']=old_public

    def test_existing_assets_fail_closed(self):
        with tempfile.TemporaryDirectory(prefix='scoutops-region-unit-') as t:
            root=Path(t); (root/'frontend/assets/nested').mkdir(parents=True)
            with self.assertRaisesRegex(RuntimeError,'existing_asset_unsafe'):
                NS['snapshot'](root,{}, {})


if __name__ == '__main__':
    unittest.main()
