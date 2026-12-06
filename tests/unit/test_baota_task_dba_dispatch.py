"""Local synthetic transport/CLI checks; never opens SSH or a database."""
import io
import json
import os
from pathlib import Path
import runpy
import subprocess
from types import SimpleNamespace
import unittest

DEPLOY = runpy.run_path(os.environ.get('SCOUTOPS_DBA_DEPLOY_SOURCE', 'scripts/deploy-account-baota.py'))
COORD = runpy.run_path('scripts/baota-account-release-coordinator.py')
BUILD, CORE, DBA = 'a' * 40, 'b' * 64, 'c' * 64


def observed():
    return dict(status='dba_capability_verified', account='scoutops_dba_20261206_01234567@127.0.0.1',
                server_uuid='11111111-1111-1111-1111-111111111111', build_sha=BUILD,
                dba_approval_sha256=DBA, log_bin=1, trust_creators=0, binlog_format='ROW',
                privileges_verified=True, connection_closed=True)


class Channel:
    def shutdown_write(self): pass
    def recv_exit_status(self): return 0


class Input(io.StringIO):
    channel = Channel()


class Output(io.BytesIO):
    channel = Channel()


class SSH:
    def __init__(self, result): self.result, self.commands, self.source = result, [], Input()
    def exec_command(self, command, timeout):
        self.commands.append(command)
        return self.source, Output(json.dumps(self.result).encode()), Output()


class DbaDispatchTests(unittest.TestCase):
    def test_explicit_route_preserves_all_three_approval_pins(self):
        steps = SimpleNamespace(task_cleanup_rebase=True, task_cleanup_dba_rebase=True,
                                task_cleanup_dba_approval_sha=DBA)
        for checking in (True, False):
            old = '--internal-check-rebase-approval' if checking else '--internal-approved-rebase-stdio'
            actual = COORD['task_cleanup_dba_cli'](steps, [old, BUILD, CORE, 'd' * 64], checking=checking)
            self.assertEqual(actual[1:], [BUILD, CORE, 'd' * 64, DBA])
            self.assertIn('dba-rebase', actual[0])

    def test_old_route_cannot_be_selected_by_a_pin_alone(self):
        with self.assertRaisesRegex(RuntimeError, 'action_required'):
            COORD['task_cleanup_dba_cli'](SimpleNamespace(task_cleanup_dba_approval_sha=DBA), [], checking=True)
        self.assertEqual(COORD['task_cleanup_dba_cli'](SimpleNamespace(), ['old'], checking=True), ['old'])

    def test_dba_route_rejects_wrong_mode_or_missing_rebase(self):
        for steps in (SimpleNamespace(task_cleanup_dba_rebase=True, task_cleanup_dba_approval_sha=DBA),
                      SimpleNamespace(task_cleanup_rebase=True, task_cleanup_dba_rebase=True, task_cleanup_dba_approval_sha='bad')):
            with self.assertRaisesRegex(RuntimeError, 'action_binding_required'):
                COORD['task_cleanup_dba_cli'](steps, ['wrong', BUILD, CORE, DBA], checking=True)

    def test_preupload_response_is_exact_and_memory_source_is_parseable(self):
        ssh = SSH(observed())
        result = DEPLOY['verify_task_cleanup_dba_capability'](ssh,
            dict(PROJECT_ROOT='/www/wwwroot/ai选品', NODE_BIN='node'), Path.cwd(), BUILD, CORE, DBA)
        self.assertEqual(result, observed())
        self.assertEqual(len(ssh.commands), 1)
        self.assertIn('--input-type=module -', ssh.commands[0])
        self.assertNotIn('--env-file', ssh.commands[0])
        self.assertNotIn('root@', ssh.source.getvalue())
        parsed = subprocess.run(['node', '--input-type=module', '--check'], input=ssh.source.getvalue(),
            text=True, encoding='utf-8', capture_output=True)
        self.assertEqual(parsed.returncode, 0, parsed.stderr[:200])

    def test_unknown_or_weakened_response_is_not_permission(self):
        for result in ({}, dict(observed(), trust_creators=1), dict(observed(), log_bin=False),
                       dict(observed(), account='root@localhost'), dict(observed(), connection_closed=False),
                       dict(observed(), dba_approval_sha256='0' * 64)):
            with self.assertRaisesRegex(RuntimeError, 'capability_unverified'):
                DEPLOY['verify_task_cleanup_dba_capability'](SSH(result),
                    dict(PROJECT_ROOT='/www/wwwroot/ai选品', NODE_BIN='node'), Path.cwd(), BUILD, CORE, DBA)

    @unittest.skipUnless(os.name == 'nt', 'exercise native non-Linux rejection without remote files')
    def test_embedded_module_tree_executes_and_native_reader_rejects_before_connection(self):
        ssh = SSH(observed())
        DEPLOY['verify_task_cleanup_dba_capability'](ssh,
            dict(PROJECT_ROOT='/www/wwwroot/ai选品', NODE_BIN='node'), Path.cwd(), BUILD, CORE, DBA)
        result = subprocess.run(['node', '--input-type=module', '-'], input=ssh.source.getvalue(),
            text=True, encoding='utf-8', capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, '')
        self.assertEqual(result.stderr.strip(), 'task_cleanup_dba_capability_unverified')

    def test_dba_pin_cannot_enable_action_before_operation_read(self):
        for keywords in (dict(dba_approval_sha=DBA), dict(dba_rebase=True, dba_approval_sha=DBA),
                         dict(rebase=True, rebase_approval_sha=CORE, dba_rebase=True)):
            with self.assertRaisesRegex(RuntimeError, 'task_cleanup_dba_'):
                DEPLOY['execute_task_cleanup'](Path.cwd(), BUILD, CORE, 'must-not-read', DBA, CORE, **keywords)

    def test_preupload_gate_remains_before_transfer_and_remote_execution(self):
        import inspect
        source = inspect.getsource(DEPLOY['execute_task_cleanup'])
        self.assertLess(source.index('verify_task_cleanup_dba_capability('), source.index('transfer_exclusive('))
        self.assertIn('else:\n                verify_task_cleanup_trigger_capability', source)

    def test_new_action_requires_both_approvals_before_network(self):
        for args in (['--task-cleanup-dba-approval-sha256', DBA], ['--task-cleanup-dba-rebase-node-only']):
            result = subprocess.run(['python', '-B', 'scripts/deploy-account-baota.py', *args],
                capture_output=True, text=True, encoding='utf-8')
            self.assertEqual(result.returncode, 2)

    def test_dba_driver_is_loaded_before_parent_removes_staging_dependency_link(self):
        source = Path('scripts/lib/task-rebase-approved-session.mjs').read_text(encoding='utf-8')
        self.assertIn('import mysql from "mysql2/promise";', source)
        self.assertNotIn('import("mysql2/promise")', source)


if __name__ == '__main__':
    import sys
    if '--observe-dba-dispatch' in sys.argv:
        if 'verify_task_cleanup_dba_capability' not in DEPLOY:
            print(json.dumps(dict(scope='local_python_transport_model', capability='unavailable')))
        else:
            ssh = SSH(observed())
            result = DEPLOY['verify_task_cleanup_dba_capability'](ssh,
                dict(PROJECT_ROOT='/www/wwwroot/ai选品', NODE_BIN='node'), Path.cwd(), BUILD, CORE, DBA)
            cli = COORD['task_cleanup_dba_cli'](SimpleNamespace(task_cleanup_rebase=True,
                task_cleanup_dba_rebase=True, task_cleanup_dba_approval_sha=DBA),
                ['--internal-approved-rebase-stdio', BUILD, CORE, 'd' * 64], checking=False)
            parsed = subprocess.run(['node', '--input-type=module', '--check'], input=ssh.source.getvalue(),
                text=True, encoding='utf-8', capture_output=True)
            assert parsed.returncode == 0
            print(json.dumps(dict(scope='local_python_transport_model', capability=result['status'],
                selected_mode=cli[0], readonly_commands=len(ssh.commands), source_parse_exit=parsed.returncode,
                production_actions=False)))
    else:
        unittest.main()
