import contextlib
import io
import json
import os
import pathlib
import runpy
import sys
import types
import unittest
from unittest.mock import patch


CONTROL = runpy.run_path(os.environ.get('SCOUTOPS_NODE_ONLY_CONTROL_SOURCE') or str(pathlib.Path(__file__).parents[2] / "scripts/baota-account-cutover-control.py"))


def run_panel(action, *, active_backup=False, valid_site=True, installed_sha=None, scope_flag=True,
              legacy_code=404, legacy_error='route_not_found', session_code=200,
              live_worker=False, live_listener=False, node_only_verifier=None, node_only_resume_verifier=None):
    root = '/www/wwwroot/ai选品'
    calls = []
    running = {'node': action != 'activate', 'python': action != 'activate'}
    if action == 'stop_failed_runtime':
        running['python'] = False
    if action == 'activate_node_only':
        running['node'] = False
    build = 'a' * 40
    rows = {
        ('sites', 29): dict(name='midouai.medouai.com', project_type='PHP', path=root + ('/frontend' if valid_site else '/wrong')),
        ('sites', 'ai选品'): dict(project_type='Node', path=root + '/backend'),
        ('sites', 'ai选品-python'): dict(project_type='Python', path=root + '/python'),
        ('crontab', 5): dict(status=0),
        ('crontab', 12): dict(status=int(active_backup)),
    }

    class Path(pathlib.PurePosixPath):
        def is_symlink(self):
            return False

        def is_dir(self):
            return True

        def is_file(self):
            return True

        def read_text(self, encoding):
            return f'BUILD_SHA={installed_sha or build}\nACCOUNT_SCOPE_MODE=retired\nRELEASE_SOURCE_MIGRATION_VERSION=0197_retire_tenancy_roots.up.sql\n'

        def resolve(self, strict):
            return self

        def iterdir(self):
            pids = [('1', 'node'), ('2', 'python')] + ([('3', 'node'), ('4', 'node')] if action in {'quiesce_node_only', 'activate_node_only'} else [])
            return [Path('/proc/' + pid) for pid, mode in pids if running[mode]]

        def read_bytes(self):
            marker = b'apps/worker/dist/index.js' if live_worker or self.parent.name == '4' else b'apps/api/dist/server.js' if self.parent.name == '3' else b'apps/backend/dist/server.js'
            return (b'/bin/node\0' + marker + b'\0' if self.parent.name != '2'
                    else b'/bin/python\0-m\0scoutops_crawler\0')

    def stop(mode, request):
        calls.append(request.project_name)
        running[mode] = False
        if mode == 'node':
            return {'status': False, 'error_msg': '项目未启动'}
        return {'status': True}

    class Node:
        def stop_project(self, request):
            return stop('node', request)

        def start_project(self, request):
            calls.append(request.project_name)
            running['node'] = True
            return {'status': True}

    class Crawler:
        def StopProject(self, request):
            return stop('python', request)

        def StartProject(self, request):
            calls.append(request.project_name)
            running['python'] = True
            return {'status': True}

    class HTTPConnection:
        def __init__(self, host, port, timeout):
            assert (host, port, timeout) == ('127.0.0.1', 4101, 2)

        def request(self, method, path, headers):
            assert method == 'GET' and headers == {'Accept': 'application/json'}
            self.path = path
            calls.append(path.rsplit('/', 1)[-1])

        def getresponse(self):
            code = 200
            if self.path.endswith('/session-status'):
                code = session_code
                body = {'data': {'authenticated': False, 'account_rehearsal': scope_flag}}
            elif '/org/' in self.path:
                code = legacy_code
                body = {'error': {'code': legacy_error}}
            else:
                body = {'data': {'build_sha': build, 'status': 'ready'}}
            return types.SimpleNamespace(status=code, read=lambda limit: json.dumps(body).encode()[:limit])

        def close(self):
            pass

    @contextlib.contextmanager
    def socket():
        yield types.SimpleNamespace(settimeout=lambda _: None, connect_ex=lambda _: 0 if
                                    running['node'] and (action != 'stop_failed_runtime' or live_listener) else 111)

    modules = {
        'pathlib': types.SimpleNamespace(Path=Path),
        'public': types.SimpleNamespace(
            M=lambda table: types.SimpleNamespace(where=lambda _, k: types.SimpleNamespace(find=lambda: rows.get((table, k[0])))),
            dict_obj=types.SimpleNamespace,
        ),
        'socket': types.SimpleNamespace(socket=socket),
        'projectModel.nodejsModel': types.SimpleNamespace(main=Node),
        'projectModel.pythonModel': types.SimpleNamespace(main=Crawler),
        'http.client': types.SimpleNamespace(HTTPConnection=HTTPConnection, HTTPException=OSError),
    }
    output = io.StringIO()
    with patch.dict(sys.modules, modules), patch.object(sys, 'path', sys.path.copy()), \
            patch.object(os, 'chdir'), patch.object(os, 'readlink', return_value=root + '/backend'), \
            contextlib.redirect_stdout(output):
        try:
            sha = build if action in {'activate', 'activate_node_only', 'stop_failed_runtime'} else None
            exec(compile(CONTROL['writer_control_source'](action, sha), '<test-panel>', 'exec'),
                 {'verify_final_drain': lambda: None, 'verify_node_only_boundary': node_only_verifier, 'verify_node_only_resume_boundary': node_only_resume_verifier})
        except RuntimeError as error:
            return calls, str(error)
    return calls, json.loads(output.getvalue().removeprefix('SCOUTOPS_RESULT='))


class PanelControlTest(unittest.TestCase):
    def test_inspect_observes_without_action(self):
        calls, result = run_panel('inspect', active_backup=True)
        self.assertEqual(calls, [])
        self.assertEqual(result['backup_tasks'], {'5': 0, '12': 1})
        self.assertEqual(result['before']['writers'], {'node': 1, 'python': 1})

    def test_quiesce_checks_target_and_backup_before_action(self):
        self.assertEqual(run_panel('quiesce', valid_site=False), ([], 'account_release_invalid_site_identity'))
        self.assertEqual(run_panel('quiesce', active_backup=True), ([], 'account_release_writer_shutdown_preflight_failed'))

    def test_quiesce_requires_both_writers_and_listener_to_be_down(self):
        calls, result = run_panel('quiesce')
        self.assertEqual(calls, ['ai选品-python', 'ai选品'])
        self.assertEqual(result['after'], {'writers': {'node': 0, 'python': 0}, 'node_listener': False,
                                          'worker_processes': 0})

    def test_failed_retired_runtime_stop_cannot_interrupt_live_listener_or_worker(self):
        for options in ({'live_listener': True}, {'live_worker': True}, {'active_backup': True}):
            self.assertEqual(run_panel('stop_failed_runtime', **options),
                             ([], 'account_release_failed_runtime_stop_not_safe'))
        self.assertEqual(run_panel('stop_failed_runtime', installed_sha='b' * 40),
                         ([], 'account_release_installed_identity_mismatch'))
        calls, result = run_panel('stop_failed_runtime')
        self.assertEqual(calls, ['ai选品'])
        self.assertEqual(result['after']['writers'], {'node': 0, 'python': 0})

    def test_activation_binds_installed_version_and_starts_python_after_node_is_ready(self):
        self.assertEqual(run_panel('activate', installed_sha='b' * 40), ([], 'account_release_installed_identity_mismatch'))
        calls, result = run_panel('activate')
        self.assertEqual(calls, ['ai选品', 'version', 'ready', 'session-status', 'memberships', 'summary', 'ai选品-python'])
        self.assertIs(result['account_routes_verified'], True)
        self.assertEqual(result['after']['writers'], {'node': 1, 'python': 1})

    def test_healthy_runtime_without_positive_scope_proof_does_not_start_python(self):
        for options in ({'scope_flag': False}, {'scope_flag': 1}, {'session_code': 302}):
            with self.subTest(options=options):
                calls, result = run_panel('activate', **options)
                self.assertEqual(calls, ['ai选品', 'version', 'ready', 'session-status'])
                self.assertEqual(result, 'account_release_node_scope_unverified')

    def test_healthy_account_runtime_with_live_legacy_route_does_not_start_python(self):
        for options in ({'legacy_code': 401}, {'legacy_code': 200}, {'legacy_error': 'not_found'}):
            with self.subTest(options=options):
                calls, result = run_panel('activate', **options)
                self.assertEqual(calls, ['ai选品', 'version', 'ready', 'session-status', 'memberships'])
                self.assertEqual(result, 'account_release_legacy_route_still_registered')


class NodeOnlyCleanupBoundaryTest(unittest.TestCase):
    def observation(self):
        import datetime
        now = datetime.datetime(2026, 12, 1, tzinfo=datetime.timezone.utc)
        stamp = lambda seconds: (now + datetime.timedelta(seconds=seconds)).isoformat()
        hashes = {name: 'a' * 64 for name in CONTROL['PYTHON_CLEANUP_MODULES']}
        observed = dict(root='/www/wwwroot/ai选品', observed_at=stamp(0), python_source_hashes=dict(hashes),
                        python_api_loopback_4101=True, python_descendants=0, unclassified_project_processes=0,
                        spool_pending_files=0, spool_quarantine_files=0, spool_temporary_files=0,
                        python_identity=dict(pid=2, start_ticks=100), python_count=1, python_thread_count=1,
                        db_connections=dict(node=7,worker=4,python=0,unattributed=0),
                        pause_owner='00000000-0000-4000-8000-000000000001', node_count=3,worker_count=1,
                        node_listener=True, drain_samples=[dict(observed_at=stamp(n), **{k:0 for k in CONTROL['NODE_ONLY_DRAIN_KEYS']}) for n in (-6,-4,-2,0)])
        return observed, hashes, now.timestamp()

    def test_node_only_requires_four_fresh_zero_samples_and_preserves_python_identity(self):
        gate=CONTROL['verify_node_only_cleanup_observation'];before,hashes,now=self.observation()
        identity=gate(before,hashes,phase='before',now=now)
        after={**before,'node_count':0,'worker_count':0,'node_listener':False,
               'db_connections':dict(node=0,worker=0,python=0,unattributed=0)}
        self.assertEqual(gate(after,hashes,phase='after',previous=identity,now=now),identity)
        calls,result=run_panel('quiesce_node_only',node_only_verifier=lambda phase,prior: identity)
        self.assertEqual(calls,['ai选品'])
        self.assertEqual(result['after']['writers'],{'node':0,'python':1})
        self.assertFalse(result['after']['node_listener'])

    def test_node_only_missing_or_failed_probe_never_stops_any_project(self):
        self.assertEqual(run_panel('quiesce_node_only'),([], 'task_cleanup_node_only_preflight_failed'))
        def fail(phase,previous):raise RuntimeError('synthetic_boundary_failed')
        self.assertEqual(run_panel('quiesce_node_only',node_only_verifier=fail),([], 'synthetic_boundary_failed'))
        self.assertEqual(run_panel('quiesce_node_only',node_only_verifier=lambda phase,prior: None),([], 'task_cleanup_node_only_identity_missing'))

    def test_node_only_post_stop_failure_never_restarts_node_or_touches_python(self):
        observed,hashes,now=self.observation();identity=CONTROL['verify_node_only_cleanup_observation'](observed,hashes,phase='before',now=now)
        def probe(phase,previous):
            if phase=='after':raise RuntimeError('synthetic_python_drift')
            return identity
        self.assertEqual(run_panel('quiesce_node_only',node_only_verifier=probe),(['ai选品'],'synthetic_python_drift'))

    def test_node_only_stale_busy_unpinned_or_unowned_observations_are_rejected(self):
        import copy
        gate=CONTROL['verify_node_only_cleanup_observation']
        for fault in ('old','hash','origin','descendant','unknown','pending','quarantine','temporary','thread','owner','three','busy','duplicate','worker_bool','unknown_connection','python_connection'):
            with self.subTest(fault=fault):
                o,h,n=self.observation();o=copy.deepcopy(o)
                if fault=='old':o['observed_at']='2026-11-30T00:00:00+00:00'
                if fault=='hash':o['python_source_hashes']['main_loop.py']='b'*64
                if fault=='origin':o['python_api_loopback_4101']=False
                if fault=='descendant':o['python_descendants']=1
                if fault=='unknown':o['unclassified_project_processes']=1
                if fault=='pending':o['spool_pending_files']=1
                if fault=='quarantine':o['spool_quarantine_files']=1
                if fault=='temporary':o['spool_temporary_files']=1
                if fault=='thread':o['python_thread_count']=2
                if fault=='owner':o['pause_owner']=None
                if fault=='three':o['drain_samples']=o['drain_samples'][:3]
                if fault=='busy':o['drain_samples'][2]['business_leases']=1
                if fault=='duplicate':o['drain_samples'][1]['observed_at']=o['drain_samples'][0]['observed_at']
                if fault=='worker_bool':o['worker_count']=True
                if fault=='unknown_connection':o['db_connections']['unattributed']=1
                if fault=='python_connection':o['db_connections']['python']=1
                with self.assertRaises(RuntimeError):gate(o,h,phase='before',now=n)

    def test_node_only_changed_python_or_pause_owner_after_stop_is_rejected(self):
        gate=CONTROL['verify_node_only_cleanup_observation'];o,h,n=self.observation();identity=gate(o,h,phase='before',now=n)
        o.update(node_count=0,worker_count=0,node_listener=False,db_connections=dict(node=0,worker=0,python=0,unattributed=0))
        for field,value in [('python_identity',dict(pid=3,start_ticks=101)),('pause_owner','00000000-0000-4000-8000-000000000002')]:
            with self.subTest(field=field):
                after={**o,field:value}
                with self.assertRaises(RuntimeError):gate(after,h,phase='after',previous=identity,now=n)

    def test_node_only_activation_verifies_runtime_without_starting_or_restarting_python(self):
        identity={'python_identity':{'pid':2,'start_ticks':100},'pause_owner':'00000000-0000-4000-8000-000000000001'}
        calls,result=run_panel('activate_node_only',node_only_resume_verifier=lambda phase,previous: identity)
        self.assertEqual(calls,['ai选品','version','ready','session-status','memberships','summary'])
        self.assertTrue(result['account_routes_verified'])
        self.assertEqual(result['after']['writers'],{'node':3,'python':1})

    def test_node_only_activation_missing_probe_or_scope_failure_never_touches_python(self):
        self.assertEqual(run_panel('activate_node_only'),([], 'task_cleanup_node_only_activation_unverified'))
        identity={'python_identity':{'pid':2,'start_ticks':100},'pause_owner':'00000000-0000-4000-8000-000000000001'}
        calls,error=run_panel('activate_node_only',scope_flag=False,node_only_resume_verifier=lambda phase,previous: identity)
        self.assertEqual(calls,['ai选品','version','ready','session-status'])
        self.assertEqual(error,'account_release_node_scope_unverified')


if __name__ == '__main__':
    unittest.main()
