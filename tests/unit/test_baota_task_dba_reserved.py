"""Same-PID receipt reservation tests: synthetic transport, no DB/service access."""
import contextlib
import copy
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

SOURCE = Path(os.environ.get('SCOUTOPS_DBA_RESERVED_SOURCE', 'scripts/baota-task-dba-reserved.py'))
M = runpy.run_path(str(SOURCE)) if SOURCE.exists() else None
D = runpy.run_path('scripts/deploy-account-baota.py')
BUILD, SHA = 'a' * 40, 'b' * 64


def templates():
    common = dict(production_root='/www/wwwroot/ai\u9009\u54c1', build_sha=BUILD,
                  window_start='2026-12-07T00:00:00Z', window_end='2026-12-13T15:00:00Z')
    names = [('cleanup_approval', 'task-cleanup-approval-v1', None),
             ('rebase_approval_template', 'task-rebase-approval-v2', 'task_compatibility_rebase'),
             ('dba_approval_template', 'task-dba-rebase-approval-v1', 'task_compatibility_dba_rebase'),
             ('maintenance_approval_template', 'task-dba-maintenance-approval-v1', 'temporary_project_dba_privileges')]
    out = dict(source=BUILD, manifest_sha256=SHA, definitions={'tables': []}, preflight={'fact': True})
    for name, protocol, action in names:
        out[name] = dict(common, protocol=protocol)
        if action: out[name]['action'] = action
    out['cleanup_approval']['preflight_sha256'] = M['digest'](M['encode'](out['preflight']))
    return out


def operation():
    return dict(pristine_schema={'tables': []}, schema_sha256=SHA, python_identity=dict(pid=99, start_ticks=100),
        python_hashes={'collector.py': SHA}, sealed_records='20440', changes={}, release_before_sha256=SHA,
        rebase_options=dict(reconciliationInput=dict(expectedJournalSha256=SHA, expectedForwardSha256=SHA),
          expectedReplacementForwardSha256=SHA, expectedBeforeDefinitionsSha256=SHA, expectedAfterDefinitionsSha256=SHA))


def bound():
    records = {}
    def write(path, value, ordered=False):
        raw = (json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n').encode() if ordered else M['encode'](value)
        records[str(path)] = dict(raw=raw, value=copy.deepcopy(value))
        return dict(path=str(path), sha256=M['digest'](raw), bytes=len(raw))
    steps = SimpleNamespace(build_sha=BUILD, plan=SHA, claim_drain=SimpleNamespace(owner='actual-owner'))
    method = M['bind_receipts']
    with patch.dict(method.__globals__, write_receipt=write, NODE=shutil.which('node')):
        with patch('time.time', return_value=1796640000):
            receipt = method(steps, operation(), templates(), {'task_cleanup_changes_sha': lambda v: SHA})
    return receipt, records


class Channel:
    def __init__(self): self.eof = 0
    def shutdown_write(self): self.eof += 1
    def recv_exit_status(self): return 0


class Stream(io.StringIO):
    def __init__(self, value=''): super().__init__(value); self.channel = Channel()


class SSH:
    def __init__(self, ready, tail=''):
        self.stdin = Stream(); self.stdout = Stream('SCOUTOPS_DBA_RESERVED=' + json.dumps(ready) + '\n' + tail)
    def exec_command(self, command, timeout): return self.stdin, self.stdout, Stream()


def ready():
    return dict(status='dba_receipts_reserved', build_sha=BUILD, coordinator_pid=os.getpid(),
        cleanup_approval_sha256=SHA, rebase_approval_sha256=SHA, dba_approval_sha256=SHA, maintenance_approval_sha256=SHA)


class ReservedTests(unittest.TestCase):
    def test_exact_template_scope_and_utc_window(self):
        with patch('time.time', return_value=1796640000):
            self.assertEqual(M['validate_templates'](templates(), BUILD, SHA), templates())
            for key, value in [('source', 'c' * 40), ('manifest_sha256', 'c' * 64), ('action', 'execute')]:
                t = templates(); t[key] = value
                with self.assertRaises(RuntimeError): M['validate_templates'](t, BUILD, SHA)
            for key in ['cleanup_approval', 'rebase_approval_template', 'dba_approval_template', 'maintenance_approval_template']:
                for field, value in [('production_root', '/other'), ('build_sha', 'c'*40), ('window_end', '2026-12-13T15:00:00+00:00')]:
                    t=templates(); t[key][field]=value
                    with self.assertRaises(RuntimeError): M['validate_templates'](t, BUILD, SHA)
        with patch('time.time', return_value=1999999999):
            with self.assertRaisesRegex(RuntimeError, 'expired'): M['validate_templates'](templates(), BUILD, SHA)

    def test_chain_is_pinned_to_actual_pid_and_owner(self):
        result, records = bound()
        self.assertEqual(result['coordinator_pid'], os.getpid())
        self.assertEqual(result['pause_owner'], 'actual-owner')
        self.assertEqual(len(records), 6)
        core = next(v for k,v in records.items() if k.endswith('-approval.json') and '-dba-' not in k and Path(k).name.startswith('task-rebase-'))
        dba = next(v for k,v in records.items() if k.endswith('-dba-approval.json'))
        maintenance = next(v for k,v in records.items() if k.endswith('-dba-maintenance-approval.json'))
        self.assertEqual(dba['value']['core_approval_sha256'], M['digest'](core['raw']))
        self.assertEqual(maintenance['value']['dba_approval_sha256'], M['digest'](dba['raw']))
        self.assertEqual(result['boundary_sha256'], core['value']['boundary_sha256'])

    def test_frame_expiry_eof_and_arbitrary_actions_fail_closed(self):
        for frame in ['', '{"action":"purge"}\n', '{"action":"execute","extra":1}\n']:
            with self.assertRaisesRegex(RuntimeError, 'execute_frame_required'):
                M['wait_execute'](time.time()+10, lambda t: True, lambda: frame)
        with self.assertRaisesRegex(RuntimeError, 'expired'):
            M['wait_execute'](time.time()-1, lambda t: True, lambda: '{"action":"execute"}\n')
        M['wait_execute'](time.time()+10, lambda t: True, lambda: '{"action":"execute"}\n')

    def test_explicit_action_before_loading_source(self):
        for args in ({}, dict(task_cleanup=True, task_cleanup_rebase=True)):
            with self.assertRaisesRegex(RuntimeError, 'explicit_action_required'):
                M['run_reserved'](args, {'evil': 'raise AssertionError()'}, {})

    def test_server_waits_before_stage_and_checks_live_boundary(self):
        # Model only the transport lifecycle, not migration success.
        for frame_ok, boundary_ok in [(False, True), (True, False), (True, True)]:
            calls=[]
            class Steps:
                build_sha=BUILD
                phase='reserved'
                def lock(self, **kwargs): return contextlib.nullcontext()
                def verify_task_cleanup_baseline_journal(self): calls.append('baseline')
                def stage_task_cleanup(self): calls.append('stage'); self.staged_manifest_sha=SHA
                def prepare_task_cleanup_boundary(self, hashes, identity):
                    calls.append('boundary')
                    self.task_cleanup_boundary=SimpleNamespace(python_identity=identity, hashes=hashes)
                def cleanup_task_cleanup(self): calls.append('cleanup'); return True
            steps=Steps(); steps.plan=SHA; steps.claim_drain=SimpleNamespace(owner='actual-owner')
            coord=dict(BaoTaRelease=lambda *a: steps, validate_task_cleanup_operation=lambda *a, **k: operation(),
                task_cleanup_changes_sha=lambda v: SHA,
                coordinate_task_cleanup_release=lambda *a, **k: calls.append('coordinate') or {'status':True})
            def wait(*a):
                calls.append('execute_frame')
                if not frame_ok: raise RuntimeError('task_cleanup_dba_reserved_execute_frame_required')
            receipt=dict(ready(), boundary_sha256=SHA)
            method=M['run_reserved']; compile_real=compile
            with patch.dict(method.__globals__, bind_receipts=lambda *a: receipt, wait_execute=wait,
                js_hash=lambda v: SHA if boundary_ok else 'c'*64,
                compile=lambda *a: compile_real('pass', 'model', 'exec'),
                exec=lambda code, namespace: namespace.update(coord)):
                output=io.StringIO()
                with contextlib.redirect_stdout(output):
                    method(dict(task_cleanup=True, task_cleanup_rebase=True, task_cleanup_dba_rebase=True,
                        operation={}, approval_sha=SHA), {'coordinator':'model'}, templates())
            result=json.loads(output.getvalue().split('SCOUTOPS_RESULT=')[1])
            self.assertEqual(result['status'], frame_ok and boundary_ok)
            if not frame_ok: self.assertNotIn('stage', calls)
            if not boundary_ok: self.assertNotIn('coordinate', calls)
            if frame_ok and boundary_ok:
                self.assertLess(calls.index('execute_frame'), calls.index('stage'))
                self.assertLess(calls.index('boundary'), calls.index('coordinate'))

    def client(self, ssh):
        method=D['reserved_dba_coordinator'].__wrapped__
        return patch.dict(method.__globals__['subprocess'].__dict__, check_output=lambda *a, **k: b'# modeled immutable source\n')

    def test_client_executes_once_and_same_pid_result(self):
        ssh=SSH(ready(), 'SCOUTOPS_DBA_HEARTBEAT='+json.dumps(dict(coordinator_pid=os.getpid(), phase='held'))+'\nSCOUTOPS_RESULT={"status":true}\n')
        with self.client(ssh), contextlib.redirect_stdout(io.StringIO()):
            with D['reserved_dba_coordinator'](ssh, {'PANEL_PYTHON':'python'}, Path.cwd(), dict(build=BUILD, approval_sha=SHA), {}) as session:
                with self.assertRaisesRegex(RuntimeError, 'execute_required'): session.result()
                self.assertNotIn('{"action":"execute"}', ssh.stdin.getvalue())
                session.execute()
                with self.assertRaisesRegex(RuntimeError, 'no_replay'): session.execute()
                self.assertTrue(session.result()['status'])
        self.assertEqual(ssh.stdin.getvalue().count('{"action":"execute"}'), 1)
        self.assertEqual(ssh.stdin.channel.eof, 1)

    def test_client_rejects_non_dict_and_changed_pin_before_execute(self):
        for r in [[], dict(ready(), coordinator_pid=True), dict(ready(), dba_approval_sha256=7), dict(ready(), build_sha='c'*40)]:
            ssh=SSH(r)
            with self.client(ssh), self.assertRaises(RuntimeError):
                with D['reserved_dba_coordinator'](ssh, {'PANEL_PYTHON':'python'}, Path.cwd(), dict(build=BUILD, approval_sha=SHA), {}): pass
            self.assertNotIn('{"action":"execute"}', ssh.stdin.getvalue())
            self.assertEqual(ssh.stdin.channel.eof, 1)

    def test_client_cancels_unexecuted_reservation(self):
        ssh=SSH(ready())
        with self.client(ssh):
            with D['reserved_dba_coordinator'](ssh, {'PANEL_PYTHON':'python'}, Path.cwd(), dict(build=BUILD, approval_sha=SHA), {}): pass
        self.assertEqual(ssh.stdin.channel.eof, 1)
        self.assertNotIn('{"action":"execute"}', ssh.stdin.getvalue())

    def test_client_wrong_pid_or_formal_failure_not_success(self):
        for tail in ['SCOUTOPS_DBA_HEARTBEAT={"coordinator_pid":1}\n', 'SCOUTOPS_RESULT={"status":false}\n', '']:
            ssh=SSH(ready(),tail)
            with self.client(ssh), self.assertRaises(RuntimeError):
                with D['reserved_dba_coordinator'](ssh, {'PANEL_PYTHON':'python'}, Path.cwd(), dict(build=BUILD, approval_sha=SHA), {}) as session:
                    session.execute(); session.result()


if __name__ == '__main__':
    if '--observe-reservation' in sys.argv:
        if M is None: print(json.dumps(dict(scope='local_modeled_reservation', capability='unavailable'), separators=(',', ':')))
        else:
            result, records=bound()
            print(json.dumps(dict(scope='local_modeled_reservation', capability='same_pid_bound', receipts=len(records), actual_pid_bound=result['coordinator_pid']==os.getpid(), service_or_database_actions=False), separators=(',', ':')))
    else: unittest.main()
