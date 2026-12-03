import io
import os
import sys
import json
import runpy
import pathlib
import hashlib
import tempfile
import subprocess
import types
import unittest
from unittest.mock import patch

REPO = pathlib.Path(__file__).resolve().parents[2]
SCRIPTS = REPO / 'scripts'
LOAD = runpy.run_path
LOCAL = LOAD(os.environ.get('SCOUTOPS_DEPLOY_ACCOUNT_SOURCE', str(SCRIPTS / 'deploy-account-baota.py')))
COORD = LOAD(os.environ.get('SCOUTOPS_TASK_COORDINATOR_SOURCE', str(SCRIPTS / 'baota-account-release-coordinator.py')))
DEPLOY = LOAD(str(SCRIPTS / 'deploy-baota.py'))
SHA = lambda body: hashlib.sha256(body).hexdigest()


def observe():
    entered = []
    def sentinel(*args):
        entered.append(True)
        raise RuntimeError('fixture_build_sentinel_no_network')
    def load(path):
        name = pathlib.Path(path).name
        if name == 'account-release-package.py': return {'build_node_only_archive': sentinel}
        if name == 'baota-account-release-coordinator.py': return COORD
        if name == 'deploy-baota.py': return DEPLOY
        raise AssertionError('unexpected fixture module')
    operation = dict(protocol='task-cleanup-operation-v1', build_sha='a'*40, pristine_schema={},
        schema_sha256='b'*64, changes={'apps/worker/dist/fixture.js':{'before':None,'after':'c'*64}},
        release_before_sha256='d'*64, python_hashes={str(i)+'.py':'e'*64 for i in range(11)},
        python_identity={'pid':99,'start_ticks':100},sealed_records='1')
    with tempfile.TemporaryDirectory(prefix='scoutops-admission-model-') as temp:
        path = pathlib.Path(temp)/'operation.json'; body=json.dumps(operation).encode();path.write_bytes(body)
        fn=LOCAL['execute_task_cleanup']
        with patch.object(fn.__globals__['runpy'],'run_path',side_effect=load):
            try:fn(REPO,'f'*40,'1'*64,path,SHA(body),'2'*64)
            except RuntimeError as error:reason=str(error)
            else:raise AssertionError('fixture must stop before any SSH')
    process=types.SimpleNamespace(stdout=io.BytesIO(b''))
    session=COORD['TaskCleanupProcess'](process,{'python_identity':{},'pause_owner':'fixture'})
    session.stderr_log=io.BytesIO(b'task_cleanup_session_binding_invalid\n')
    with patch.object(COORD['select'],'select',return_value=([process.stdout],[],[])):
        try:session.receive('fenced',None)
        except RuntimeError as error:child=str(error)
        else:raise AssertionError('EOF must fail closed')
    return dict(scope='synthetic_entry_and_child_stream_no_network',package_build_entered=bool(entered),error=reason,child_error=child)


class SchemaAdmissionTest(unittest.TestCase):
    def test_invalid_schema_is_rejected_before_build_or_network(self):
        result=observe()
        self.assertFalse(result['package_build_entered'])
        self.assertEqual(result['error'],'task_cleanup_operation_schema_binding_invalid')
        self.assertEqual(result['child_error'],'task_cleanup_child_task_cleanup_session_binding_invalid')

    def test_real_fixture_roundtrip_preserves_digest_and_sorted_nested_keys_do_not(self):
        schema=json.loads((REPO/'tests/fixtures/collection-task-provenance-schema.json').read_text(encoding='utf-8'))
        code="import fs from 'node:fs';import {buildTaskProvenancePlan} from './scripts/lib/collection-task-provenance-plan.mjs';process.stdout.write(buildTaskProvenancePlan(JSON.parse(fs.readFileSync(0,'utf8'))).schema_sha256);"
        node=DEPLOY['local_node_executable']()
        expected=subprocess.check_output([node,'--input-type=module','-e',code],cwd=REPO,input=json.dumps(schema).encode()).decode()
        fn=LOCAL['verify_task_cleanup_schema_binding']
        fn(REPO,node,dict(pristine_schema=schema,schema_sha256=expected))
        reordered=json.loads(json.dumps(schema,sort_keys=True))
        with self.assertRaisesRegex(RuntimeError,'operation_schema_binding_invalid'):
            fn(REPO,node,dict(pristine_schema=reordered,schema_sha256=expected))

    def test_child_unknown_stderr_is_never_reflected(self):
        process=types.SimpleNamespace(stdout=io.BytesIO(b''))
        session=COORD['TaskCleanupProcess'](process,{})
        session.stderr_log=io.BytesIO(b'Cookie=secret-value\n')
        with patch.object(COORD['select'],'select',return_value=([process.stdout],[],[])):
            with self.assertRaisesRegex(RuntimeError,'^account_release_database_session_lost$'):
                session.receive('fenced',None)


if __name__=='__main__':
    if '--observe' in sys.argv:print(json.dumps(observe()))
    else:unittest.main()
