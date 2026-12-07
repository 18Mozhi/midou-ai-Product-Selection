"""Synthetic MySQL management cursor. No SSH, MySQL, credential or service access."""
import json
import os
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch

SOURCE = Path(os.environ.get('SCOUTOPS_DBA_MAINTENANCE_SOURCE', 'scripts/baota-task-dba-maintenance.py'))
MODULE = runpy.run_path(str(SOURCE)) if SOURCE.exists() else {}
USER = 'scoutops_dba_20261206_01234567'
UUID = '11111111-1111-1111-1111-111111111111'


class Audit:
    def __init__(self): self.rows, self.fail = [], False
    def append(self, event):
        if self.fail: raise RuntimeError('synthetic_audit_write_error')
        self.rows.append(event)


class Database:
    def __init__(self):
        self.locked, self.global_, self.schema, self.sessions = True, set(), set(), []
        self.sql, self.fail_after, self.server = [], None, UUID
        self.account, self.trust = 'root@localhost', 0

    def cursor(self):
        db = self
        class Cursor:
            description = None
            rows = []
            def execute(self, sql, params):
                db.sql.append((sql, params))
                if sql.startswith('SELECT CURRENT_USER'):
                    rows = [dict(account=db.account, db=None, version='5.7.44', server_uuid=db.server,
                                 log_bin=1, trust_creators=db.trust, binlog_format='ROW', autocommit=1)]
                elif sql.startswith('SELECT * FROM mysql.user'):
                    assert params == (USER,)
                    rows = [dict(User=USER, Host='127.0.0.1', plugin='mysql_native_password',
                        account_locked='Y' if db.locked else 'N',
                        Super_priv='Y' if 'SUPER' in db.global_ else 'N',
                        Process_priv='Y' if 'PROCESS' in db.global_ else 'N', Grant_priv='N')]
                elif sql.startswith('SHOW GRANTS'):
                    assert params == (USER, '127.0.0.1')
                    rows = [{'grant': 'GRANT ' + (', '.join(sorted(db.global_)) or 'USAGE') + ' ON *.* TO fixture'}]
                    if db.schema: rows.append({'grant': 'GRANT ' + ', '.join(sorted(db.schema)) + ' ON `product_scout`.* TO fixture'})
                elif sql.startswith('SELECT ID FROM information_schema.PROCESSLIST'):
                    assert params == (USER,)
                    rows = db.sessions
                else:
                    assert params == (USER, '127.0.0.1')
                    if sql == 'GRANT SUPER, PROCESS ON *.* TO %s@%s': db.global_ = {'SUPER', 'PROCESS'}
                    elif sql == 'GRANT TRIGGER ON `product_scout`.* TO %s@%s': db.schema = {'TRIGGER'}
                    elif sql == 'ALTER USER %s@%s ACCOUNT UNLOCK': db.locked = False
                    elif sql == 'ALTER USER %s@%s ACCOUNT LOCK': db.locked = True
                    elif sql == 'REVOKE ALL PRIVILEGES, GRANT OPTION FROM %s@%s': db.global_, db.schema = set(), set()
                    else: raise AssertionError('forbidden SQL')
                    if db.fail_after == sql:
                        db.fail_after = None
                        raise RuntimeError('synthetic_ack_lost_no_retry')
                    rows = []
                self.description = [(key,) for key in rows[0]] if rows else None
                self.rows = [tuple(row.values()) for row in rows]
            def fetchall(self): return self.rows
            def close(self): pass
        return Cursor()


def fixture():
    db, audit, state = Database(), Audit(), dict(approval=True, calls=0, revoke_at=None)
    def authorize():
        state['calls'] += 1
        if not state['approval'] or state['calls'] == state['revoke_at']:
            raise RuntimeError('synthetic_approval_revoked')
    lifecycle = MODULE['AccountLifecycle'](db, USER + '@127.0.0.1', UUID, authorize, audit)
    return db, audit, state, lifecycle


class MaintenanceTests(unittest.TestCase):
    def test_real_audit_bytes_chain_readback_and_tamper_rejection_with_modeled_linux_metadata(self):
        import tempfile
        import hashlib
        audit_class = MODULE['Audit']
        # Only Linux ownership/NOFOLLOW/directory-fsync are modeled on Windows.
        # File writes, fsync, byte readback, hash links and cleanup are real.
        with tempfile.TemporaryDirectory(prefix='scoutops-dba-maintenance-audit-') as directory:
            path=Path(directory)/'audit.jsonl'
            with patch.dict(audit_class.__init__.__globals__, fsync_parent=lambda p:None,
                            protected=lambda p,expected=None:Path(p).read_bytes()), \
                    patch.object(os,'O_NOFOLLOW',getattr(os,'O_NOFOLLOW',0),create=True):
                audit=audit_class(path)
                try:
                    audit.append(dict(phase='begin'));audit.append(dict(phase='intent'))
                    raw=path.read_bytes().splitlines();rows=[json.loads(line) for line in raw]
                    self.assertEqual(rows[1]['previous_sha256'],hashlib.sha256(raw[0]).hexdigest())
                    path.write_bytes(path.read_bytes()+b'tampered')
                    with self.assertRaisesRegex(RuntimeError,'audit_changed'):audit.append(dict(phase='acknowledged'))
                finally:audit.close()

    def test_invalid_initial_state_is_not_reported_safe_when_activation_never_started(self):
        db, _, _, lifecycle=fixture();db.global_={'SUPER'}
        with self.assertRaisesRegex(RuntimeError,'account_state_unverified'):lifecycle.activate()
        with self.assertRaisesRegex(RuntimeError,'account_state_unverified'):lifecycle.finish()
        self.assertFalse(any(s.startswith(('GRANT','ALTER','REVOKE')) for s,_ in db.sql))

    def test_independent_maintenance_approval_binds_scope_and_rechecks_revocation(self):
        from datetime import datetime, timezone, timedelta
        root, build = str(MODULE['ROOT']), 'a' * 40
        start = (datetime.now(timezone.utc) - timedelta(seconds=60)).isoformat().replace('+00:00', 'Z')
        end = (datetime.now(timezone.utc) + timedelta(seconds=60)).isoformat().replace('+00:00', 'Z')
        ref = dict(protocol='scoutops-dba-reference-v1', project_root=root, database='product_scout',
            account=USER+'@127.0.0.1', server_uuid=UUID, state='locked_usage_only', port=3306,
            requires_new_migration_window_confirmation=True, global_super=False, global_process=False, schema_trigger=False)
        ref_raw = json.dumps(ref).encode()
        dba = dict(protocol='task-dba-rebase-approval-v1', action='task_compatibility_dba_rebase',
            production_root=root, build_sha=build, dba_account=ref['account'], server_uuid=UUID,
            identity_reference_sha256=MODULE['digest'](ref_raw), window_start=start, window_end=end)
        dba_raw = json.dumps(dba).encode()
        approval = dict(protocol='task-dba-maintenance-approval-v1', action='temporary_project_dba_privileges',
            production_root=root, build_sha=build, dba_approval_sha256=MODULE['digest'](dba_raw),
            manager_source_sha256=MODULE['MANAGER_SHA'], initial_state='locked_usage_only', final_state='locked_usage_only',
            root_account_management_exception=True, approval_event_sha256='b'*64, approved_by='synthetic-operator',
            **{k:dba[k] for k in ('dba_account','server_uuid','identity_reference_sha256','window_start','window_end')})
        prefix=root+'/config/task-rebase-'+build
        files={prefix+'-dba-approval.json':dba_raw, root+'/config/scoutops-dba-reference.json':ref_raw}
        def read(path, expected=None):
            raw=next(raw for name,raw in files.items() if str(Path(name))==str(Path(path)))
            if expected is not None and MODULE['digest'](raw)!=expected: raise RuntimeError('synthetic_file_changed')
            return raw
        for mutate in (lambda a:None, lambda a:a.update(root_account_management_exception=False),
                       lambda a:a.update(privileges=['ALL']), lambda a:a.update(production_root='/other')):
            a=dict(approval);mutate(a);raw=json.dumps(a).encode();files[prefix+'-dba-maintenance-approval.json']=raw
            binding=dict(buildSha=build,dbaApprovalSha256=MODULE['digest'](dba_raw),maintenanceApprovalSha256=MODULE['digest'](raw))
            with patch.dict(MODULE['load_authorization'].__globals__, protected=read):
                if a != approval:
                    with self.assertRaisesRegex(RuntimeError,'scope_invalid'): MODULE['load_authorization'](binding)
                else:
                    actual,authorize,_=MODULE['load_authorization'](binding)
                    self.assertEqual(actual['dba_account'],ref['account'])
                    files[prefix+'-dba-maintenance-approval.json']=b'revoked'
                    with self.assertRaisesRegex(RuntimeError,'file_changed'): authorize()

    def test_control_eof_close_expiry_and_invalid_command(self):
        wait = MODULE['wait_for_close']
        calls = []
        wait(lambda: calls.append('authorize'), 10, readable=lambda timeout: True, readline=lambda: '', now=lambda: 0)
        self.assertEqual(calls, ['authorize'])
        wait(lambda: None, 10, readable=lambda timeout: True, readline=lambda: '{"action":"close"}\n', now=lambda: 0)
        wait(lambda: None, 0, readable=lambda timeout: self.fail(), now=lambda: 0)
        with self.assertRaisesRegex(RuntimeError, 'control_invalid'):
            wait(lambda: None, 10, readable=lambda timeout: True, readline=lambda: '{"action":"grant"}\n', now=lambda: 0)

    def test_idle_wait_rechecks_approval_every_five_seconds(self):
        calls = []
        def approve():
            calls.append('approve')
            if len(calls) > 1: raise RuntimeError('revoked')
        def readable(timeout):
            self.assertEqual(timeout, 5)
            return False
        with self.assertRaisesRegex(RuntimeError, 'revoked'):
            MODULE['wait_for_close'](approve, 60, readable=readable, now=lambda: 0)

    def test_activate_and_finish_use_only_exact_account_management_statements(self):
        db, audit, _, lifecycle = fixture()
        lifecycle.activate()
        self.assertFalse(db.locked)
        result = lifecycle.finish()
        self.assertEqual(result['status'], 'locked_usage_verified')
        self.assertTrue(db.locked)
        self.assertEqual((db.global_, db.schema), (set(), set()))
        mutations = [sql for sql, _ in db.sql if not sql.startswith(('SELECT', 'SHOW'))]
        self.assertEqual(len(mutations), 5)
        self.assertIn('ACCOUNT UNLOCK', mutations[2])
        self.assertIn('ACCOUNT LOCK', mutations[3])
        self.assertEqual(audit.rows[-1]['phase'], 'closed_verified')

    def test_lost_grant_ack_is_not_retried_and_unconditional_cleanup_restores_safe_state(self):
        for sql in ('GRANT SUPER, PROCESS ON *.* TO %s@%s', 'GRANT TRIGGER ON `product_scout`.* TO %s@%s',
                    'ALTER USER %s@%s ACCOUNT UNLOCK'):
            db, audit, _, lifecycle = fixture()
            db.fail_after = sql
            with self.assertRaisesRegex(RuntimeError, 'statement_unknown'): lifecycle.activate()
            self.assertTrue(lifecycle.finish()['account_safe'])
            self.assertTrue(db.locked)
            self.assertFalse(db.global_ or db.schema)
            self.assertEqual(sum(s == sql for s, _ in db.sql), 1)
            self.assertTrue(any(r['phase'] == 'unknown' for r in audit.rows))

    def test_revoked_approval_cannot_prevent_revoke_and_lock(self):
        db, _, state, lifecycle = fixture()
        state['revoke_at'] = 3
        with self.assertRaisesRegex(RuntimeError, 'approval_revoked'): lifecycle.activate()
        state['approval'] = False
        self.assertTrue(lifecycle.finish()['account_safe'])
        self.assertTrue(db.locked)
        self.assertFalse(db.global_ or db.schema)

    def test_audit_failure_does_not_skip_cleanup_but_cannot_claim_audited_success(self):
        db, audit, _, lifecycle = fixture()
        lifecycle.activate(); audit.fail = True
        with self.assertRaisesRegex(RuntimeError, 'audit_write_error'): lifecycle.finish()
        self.assertTrue(db.locked)
        self.assertFalse(db.global_ or db.schema)

    def test_unknown_cleanup_ack_remains_unknown_with_actual_safe_state_readback(self):
        db, _, _, lifecycle = fixture()
        lifecycle.activate(); db.fail_after = 'ALTER USER %s@%s ACCOUNT LOCK'
        result = lifecycle.finish()
        self.assertTrue(result['account_safe'])
        self.assertIn('lock_ack_unknown', result['unknown_cleanup'])
        self.assertEqual(sum('ACCOUNT LOCK' in s for s, _ in db.sql), 1)

    def test_residual_session_is_not_killed_or_misreported_safe(self):
        db, _, _, lifecycle = fixture()
        lifecycle.activate(); db.sessions = [{'ID': 123}]
        with self.assertRaisesRegex(RuntimeError, 'sessions_still_open_no_kill'): lifecycle.finish()
        self.assertTrue(db.locked)
        self.assertFalse(db.global_ or db.schema)
        self.assertFalse(any(s.startswith('KILL') for s, _ in db.sql))

    def test_other_server_or_nonlocal_management_identity_performs_no_grant(self):
        for value in ('other-server', 'product_scout@127.0.0.1'):
            db, _, _, lifecycle = fixture()
            if value == 'other-server': db.server = value
            else: db.account = value
            with self.assertRaisesRegex(RuntimeError, 'management_identity_invalid'): lifecycle.activate()
            self.assertFalse(any(s.startswith('GRANT') for s, _ in db.sql))

    def test_shared_setting_change_is_not_fixed_and_still_allows_cleanup(self):
        db, _, _, lifecycle = fixture()
        lifecycle.activate(); db.trust = 1
        with self.assertRaisesRegex(RuntimeError, 'security_settings_changed'): lifecycle.finish()
        self.assertEqual(db.trust, 1)
        self.assertTrue(db.locked)
        self.assertFalse(db.global_ or db.schema)

    def test_only_dedicated_loopback_principal_is_accepted(self):
        for account in ('root@localhost', 'product_scout@127.0.0.1', USER + '@%'):
            with self.assertRaisesRegex(RuntimeError, 'dedicated_account_required'):
                MODULE['AccountLifecycle'](Database(), account, UUID, lambda: None, Audit())

    def test_lifecycle_cannot_replay_activation_or_cleanup(self):
        _, _, _, lifecycle = fixture()
        lifecycle.activate()
        with self.assertRaisesRegex(RuntimeError, 'no_replay'): lifecycle.activate()
        lifecycle.finish()
        with self.assertRaisesRegex(RuntimeError, 'no_replay'): lifecycle.finish()


class ClientTests(unittest.TestCase):
    def test_missing_helper_exit_status_times_out_without_killing_or_signing_success(self):
        import io
        deploy=runpy.run_path('scripts/deploy-account-baota.py')
        class Stream(io.StringIO):
            @property
            def channel(self):return self
            def shutdown_write(self):pass
            def exit_status_ready(self):return False
            def recv_exit_status(self):raise AssertionError('must not block waiting for exit')
        output=Stream(''.join('SCOUTOPS_DBA_MAINTENANCE='+json.dumps(v)+'\n' for v in (
            dict(status='active_verified',build_sha='a'*40),dict(status='locked_usage_verified',account_safe=True))))
        ssh=type('SSH',(),{'exec_command':lambda self,*a,**kw:(Stream(),output,Stream())})()
        with patch.object(deploy['subprocess'],'check_output',return_value=SOURCE.read_bytes()), \
                patch.object(deploy['time'],'monotonic',side_effect=[0,61]):
            with self.assertRaisesRegex(RuntimeError,'helper_exit_unverified'):
                with deploy['project_dba_maintenance'](ssh,
                    dict(PROJECT_ROOT='/www/wwwroot/ai选品',PANEL_PYTHON='panel-python'),Path.cwd(),
                    'a'*40,'b'*64,'c'*64):pass

    def test_client_closes_and_verifies_even_when_release_body_fails(self):
        import io
        deploy = runpy.run_path('scripts/deploy-account-baota.py')
        class Channel:
            eof = False
            def shutdown_write(self): self.eof = True
            def recv_exit_status(self): return 0
            def exit_status_ready(self): return True
        class Input(io.StringIO): channel = Channel()
        class Output(io.StringIO): channel = Channel()
        first = dict(status='active_verified', build_sha='a' * 40)
        final = dict(status='locked_usage_verified', account_safe=True, unknown_cleanup=[])
        source = Input()
        output = Output(''.join('SCOUTOPS_DBA_MAINTENANCE=' + json.dumps(v) + '\n' for v in (first, final)))
        class SSH:
            def exec_command(self, command, timeout):
                self.command = command
                return source, output, Output('')
        ssh = SSH()
        with patch.object(deploy['subprocess'], 'check_output', return_value=SOURCE.read_bytes()) as git:
            with self.assertRaisesRegex(RuntimeError, 'release_failure'):
                with deploy['project_dba_maintenance'](ssh,
                    dict(PROJECT_ROOT='/www/wwwroot/ai选品', PANEL_PYTHON='panel-python'), Path.cwd(),
                    'a' * 40, 'b' * 64, 'c' * 64) as receipt:
                    raise RuntimeError('release_failure')
            self.assertEqual(git.call_args.args[0], ['git', 'show', 'a'*40+':scripts/baota-task-dba-maintenance.py'])
        self.assertEqual(source.getvalue(), '{"action":"close"}\n')
        self.assertTrue(source.channel.eof)
        self.assertEqual(receipt['cleanup'], final)
        self.assertNotIn('password', ssh.command.lower())  # Source has no password literals or credentials.

    def test_client_never_accepts_cleanup_unknown_as_success(self):
        import io
        deploy = runpy.run_path('scripts/deploy-account-baota.py')
        class Stream(io.StringIO):
            def shutdown_write(self): pass
            def recv_exit_status(self): return 0
            def exit_status_ready(self): return True
            @property
            def channel(self): return self
        output = Stream('SCOUTOPS_DBA_MAINTENANCE=' + json.dumps(dict(status='active_verified', build_sha='a' * 40)) +
            '\nSCOUTOPS_DBA_MAINTENANCE=' + json.dumps(dict(status=False, account_safe=False)) + '\n')
        ssh = type('SSH', (), {'exec_command': lambda self, *a, **kw: (Stream(), output, Stream())})()
        with patch.object(deploy['subprocess'], 'check_output', return_value=SOURCE.read_bytes()):
            with self.assertRaisesRegex(RuntimeError, 'cleanup_unverified'):
                with deploy['project_dba_maintenance'](ssh,
                    dict(PROJECT_ROOT='/www/wwwroot/ai选品', PANEL_PYTHON='panel-python'), Path.cwd(),
                    'a' * 40, 'b' * 64, 'c' * 64): pass


if __name__ == '__main__':
    import sys
    if '--observe-maintenance' in sys.argv:
        if not MODULE:
            print(json.dumps(dict(scope='local_modeled_account_management', capability='unavailable')))
        else:
            db, _, _, lifecycle = fixture()
            lifecycle.activate(); result = lifecycle.finish()
            print(json.dumps(dict(scope='local_modeled_account_management', capability=result['status'],
                locked=db.locked, global_privileges=len(db.global_), schema_privileges=len(db.schema),
                mutating_statements=sum(not s.startswith(('SELECT', 'SHOW')) for s, _ in db.sql),
                migration_or_service_actions=False)))
    else: unittest.main()
