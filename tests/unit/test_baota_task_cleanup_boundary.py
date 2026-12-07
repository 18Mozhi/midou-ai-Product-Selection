import copy
import datetime
import hashlib
import json
import os
import pathlib
import runpy
import tempfile
import types
import unittest
from unittest.mock import patch

SCRIPTS=pathlib.Path(__file__).parents[2]/'scripts'
ADAPTER=runpy.run_path(os.environ.get('SCOUTOPS_TASK_BOUNDARY_ADAPTER_SOURCE') or str(SCRIPTS/'baota-task-cleanup-boundary.py'))
CONTROL=runpy.run_path(str(SCRIPTS/'baota-account-cutover-control.py'))
COORD=runpy.run_path(str(SCRIPTS/'baota-account-release-coordinator.py'))
BUILD='a'*40

class BoundaryAdapterTest(unittest.TestCase):
    def fixture(self, run):
        with tempfile.TemporaryDirectory(prefix='scoutops-live-boundary-adapter-') as scratch:
            root=pathlib.Path(scratch);stage=root/'config'/('account-release-'+BUILD)
            probe=stage/'backend/scripts/task-cleanup-node-only-probe.mjs';probe.parent.mkdir(parents=True);probe.write_bytes((SCRIPTS/'task-cleanup-node-only-probe.mjs').read_bytes())
            (root/'backend').mkdir();digest=hashlib.sha256(probe.read_bytes()).hexdigest()
            hashes={name:'a'*64 for name in CONTROL['PYTHON_CLEANUP_MODULES']};identity={'pid':99,'start_ticks':100}
            trace=[]
            class Drain:
                pause_attempted=True
                owner='00000000-0000-4000-8000-000000000001'
                def __init__(self):self.root=root;self.backend=root/'backend';self.samples=[]
                def drain(self):
                    trace.append('drain');now=datetime.datetime.now(datetime.timezone.utc).timestamp()
                    self.samples=[{'observed_at_unix':now+n,'counts':{k:0 for k in CONTROL['NODE_ONLY_DRAIN_KEYS']}} for n in (-6,-4,-2,0)]
                def verify_active(self,build):self_test.assertEqual(build,BUILD);trace.append('active')
            self_test=self;drain=Drain()
            observed=dict(root='/www/wwwroot/ai选品',python_source_hashes=hashes,python_identity=identity,python_count=1,
                python_thread_count=1,python_descendants=0,unclassified_project_processes=0,python_api_loopback_4101=True,
                spool_pending_files=0,spool_quarantine_files=0,spool_temporary_files=0,pause_owner=drain.owner,
                node_count=3,worker_count=1,node_listener=True,db_connections=dict(node=7,worker=4,python=0,unattributed=0),
                intake=dict(schedules=0,rules=0,waiting=0,in_flight=0,browser_leased=0,scheduler_leases=0,profile_leases=0))
            def process(command,**kwargs):
                self.assertEqual(kwargs['cwd'],str(root/'backend'));self.assertFalse(kwargs.get('shell',False));self.assertIn('START TRANSACTION READ ONLY',command[4]);self.assertNotIn('CANARY',repr(command));trace.append('collect')
                data=copy.deepcopy(observed);data['observed_at']=datetime.datetime.now(datetime.timezone.utc).isoformat();return types.SimpleNamespace(returncode=0,stdout=json.dumps(data),stderr='')
            cls=ADAPTER['NodeOnlyTaskCleanupBoundary'];globals=cls.__init__.__globals__
            with patch.dict(globals,ROOT=root),patch.object(globals['subprocess'],'run',side_effect=process):
                boundary=cls(BUILD,drain,CONTROL,hashes,identity,digest)
                run(types.SimpleNamespace(root=root,stage=stage,probe=probe,digest=digest,hashes=hashes,identity=identity,
                    drain=drain,observed=observed,boundary=boundary,trace=trace,cls=cls))

    def test_actual_probe_callbacks_cover_quiesce_and_activation_with_same_python(self):
        def run(f):
            held=f.boundary.quiesce('before',None);self.assertEqual(held['python_identity'],f.identity)
            f.observed.update(node_count=0,worker_count=0,node_listener=False,db_connections=dict(node=0,worker=0,python=0,unattributed=0))
            self.assertEqual(f.boundary.quiesce('after',held),held);self.assertEqual(f.boundary.activate('before',None),held)
            f.observed.update(node_count=3,worker_count=1,node_listener=True,db_connections=dict(node=7,worker=4,python=0,unattributed=0))
            self.assertEqual(f.boundary.activate('after',held),held);self.assertIn('active',f.trace);self.assertEqual(f.trace.count('drain'),2)
        self.fixture(run)

    def test_unowned_pause_drift_or_busy_intake_refuses_before_panel_can_act(self):
        def run(f):
            f.drain.pause_attempted=False
            with self.assertRaisesRegex(RuntimeError,'owned_pause'):f.boundary.quiesce('before',None)
            self.assertEqual(f.trace,[]);f.drain.pause_attempted=True
            f.observed['intake']['waiting']=1
            with self.assertRaisesRegex(RuntimeError,'intake_not_drained'):f.boundary.quiesce('before',None)
            f.observed['intake']['waiting']=0;f.observed['python_identity']={'pid':101,'start_ticks':999}
            with self.assertRaisesRegex(RuntimeError,'python_or_owner_changed'):f.boundary.quiesce('before',None)
        self.fixture(run)

    def test_probe_hash_is_frozen_and_installed_fallback_is_same_approved_file(self):
        def run(f):
            original=f.probe.read_bytes();f.probe.write_bytes(b'changed')
            with self.assertRaisesRegex(RuntimeError,'probe_hash_changed'):f.boundary.collect()
            self.assertEqual(f.trace,[])
            fixed=f.root/'backend/scripts/task-cleanup-node-only-probe.mjs';fixed.parent.mkdir(parents=True);fixed.write_bytes(original);f.probe.unlink()
            self.assertEqual(f.boundary.collect()['python_identity'],f.identity)
        self.fixture(run)

    def test_coordinator_manifest_factory_and_panel_callbacks_are_bound(self):
        def run(f):
            (f.stage/'manifest.json').write_text(json.dumps({'build_sha':BUILD,'files':{'backend/scripts/task-cleanup-node-only-probe.mjs':f.digest}}),encoding='utf-8')
            obj=COORD['BaoTaRelease'].__new__(COORD['BaoTaRelease']);obj.build_sha=BUILD;obj.previous='b'*40;obj.stage_path=f.stage;obj.claim_drain=f.drain
            obj.parts={'task_boundary':ADAPTER,'control':CONTROL}
            obj.prepare_task_cleanup_boundary(f.hashes,f.identity);self.assertIsInstance(obj.task_cleanup_boundary,f.cls)
            called=[]
            obj.task_cleanup_boundary=types.SimpleNamespace(quiesce=lambda *args:called.append('quiesce'),activate=lambda *args:called.append('activate'))
            def source(action,sha,*args):
                if action=='activate_node_only':self.assertEqual(sha,BUILD)
                name='verify_node_only_resume_boundary' if action=='activate_node_only' else 'verify_node_only_boundary'
                return name+"('before',None)\nprint('SCOUTOPS_RESULT={\"status\":true}')"
            obj.parts['control']={'writer_control_source':source}
            self.assertTrue(obj._panel('quiesce_node_only')['status']);self.assertTrue(obj._panel('activate_node_only')['status']);self.assertEqual(called,['quiesce','activate'])
            del obj.task_cleanup_boundary
            with self.assertRaisesRegex(RuntimeError,'adapter_required'):obj._panel('quiesce_node_only')
        self.fixture(run)

    def test_invalid_phase_cannot_skip_quiesce(self):
        def run(f):
            with self.assertRaisesRegex(RuntimeError,'without_quiesce'):f.boundary.activate('before',None)
            with self.assertRaisesRegex(RuntimeError,'phase_invalid'):f.boundary.quiesce('after',{})
        self.fixture(run)

    def test_completed_adoption_takes_four_fresh_stopped_probes_without_live_worker_fiction(self):
        def run(f):
            pause=f.root/'runtime/verification/collection-claims.pause';pause.parent.mkdir(parents=True)
            pause.write_text(json.dumps(dict(maintenanceId=f.drain.owner)),encoding='utf-8')
            sha=hashlib.sha256(pause.read_bytes()).hexdigest()
            f.drain.pause_attempted=False
            f.observed.update(node_count=0,worker_count=0,node_listener=False,db_connections=dict(node=0,worker=0,python=0,unattributed=0))
            with patch.object(f.cls.adopt_stopped.__globals__['time'],'sleep'):
                identity=f.boundary.adopt_stopped(f.drain.owner,sha)
            self.assertEqual(f.trace,['collect']*4)
            self.assertEqual(identity['python_identity'],f.identity)
            self.assertEqual(len(f.boundary.stopped_adoption_samples),4)
            self.assertEqual(f.drain.samples,[])
            self.assertTrue(f.drain.pause_attempted)
        self.fixture(run)

if __name__=='__main__':unittest.main()
