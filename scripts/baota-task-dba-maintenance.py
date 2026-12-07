"""Project-only temporary account privileges. No migration, business DML or service control.

This is a separately approved account-management capability, not a production action
selected by an operation document. Root is used only on the verified local management
connection and only for this dedicated account. No credentials are returned.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import select
import signal
import stat
import sys
import time
from datetime import datetime, timezone

ROOT = Path('/www/wwwroot/ai\u9009\u54c1')
MANAGER = Path('/www/server/panel/class/panelMysql.py')
MANAGER_SHA = 'ed13c53807a6240cd2cb4e5d05da91586fd989ffd52b7156aec38c21904f14b1'


def digest(raw): return hashlib.sha256(raw).hexdigest()
def fail(condition, code):
    if condition: raise RuntimeError('task_cleanup_dba_maintenance_' + code)


def protected(path, expected=None):
    path = Path(path)
    fail(os.name != 'posix' or os.geteuid() != 0, 'linux_root_reader_required')
    fail(path.parent != ROOT / 'config', 'project_path_required')
    for parent in (Path('/www'), Path('/www/wwwroot'), ROOT, ROOT / 'config'):
        s = parent.lstat()
        fail(not stat.S_ISDIR(s.st_mode) or s.st_uid != 0 or s.st_mode & 0o022 or parent.resolve() != parent,
             'parent_untrusted')
    fd = os.open(str(path), os.O_RDONLY | os.O_NOFOLLOW)
    try:
        before = os.fstat(fd)
        fail(not stat.S_ISREG(before.st_mode) or before.st_uid != 0 or
             stat.S_IMODE(before.st_mode) != 0o600 or before.st_nlink != 1 or before.st_size > 65536,
             'private_file_required')
        with os.fdopen(os.dup(fd), 'rb') as stream: raw = stream.read(65537)
        after, named = os.fstat(fd), path.lstat()
        fail((before.st_dev, before.st_ino) != (named.st_dev, named.st_ino) or
             (before.st_size, before.st_mtime_ns, before.st_ctime_ns) !=
             (after.st_size, after.st_mtime_ns, after.st_ctime_ns) or len(raw) != before.st_size,
             'file_changed')
        fail(expected is not None and digest(raw) != expected, 'file_changed')
        return raw
    finally: os.close(fd)


def fsync_parent(path):
    directory = os.open(str(Path(path).parent), os.O_RDONLY | os.O_DIRECTORY)
    try: os.fsync(directory)
    finally: os.close(directory)


class Audit:
    def __init__(self, path):
        self.path, self.raw, self.rows = Path(path), b'', []
        self.fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW |
                          getattr(os, 'O_BINARY', 0), 0o600)
        fsync_parent(self.path)

    def append(self, event):
        fail(protected(self.path) != self.raw, 'audit_changed')
        row = dict(sequence=len(self.rows), previous_sha256=digest(self.rows[-1]) if self.rows else '0' * 64,
                   **event)
        encoded = json.dumps(row, sort_keys=True, separators=(',', ':')).encode()
        line = encoded + b'\n'
        fail(os.write(self.fd, line) != len(line), 'audit_write_failed')
        os.fsync(self.fd)
        self.raw += line
        fail(protected(self.path) != self.raw, 'audit_readback_failed')
        self.rows.append(encoded)

    def close(self): os.close(self.fd)


def query(connection, sql, params=()):
    cursor = connection.cursor()
    try:
        cursor.execute(sql, params)
        names = [d[0] for d in (cursor.description or [])]
        return [dict(row) if isinstance(row, dict) else dict(zip(names, row)) for row in cursor.fetchall()] if names else []
    finally: cursor.close()


def grants(rows):
    result = {}
    for row in rows:
        for raw in row.values():
            text = str(raw)
            m = re.match(r'^GRANT (.+?) ON (\*\.\*|`product_scout`\.\*) TO ', text, re.I)
            fail(not m or re.search(r'WITH GRANT OPTION', text, re.I), 'unexpected_grants')
            result.setdefault(m[2], set()).update(v.strip().upper() for v in m[1].split(','))
    return {key: value - {'USAGE'} for key, value in result.items() if value - {'USAGE'}}


class AccountLifecycle:
    """Captured management connection and independent authorization. Never retries SQL."""
    def __init__(self, connection, account, server_uuid, authorize, audit):
        fail(not re.fullmatch(r'scoutops_dba_\d{8}_[a-f0-9]{8}@127\.0\.0\.1', account or ''),
             'dedicated_account_required')
        fail(not re.fullmatch(r'[a-f0-9-]{36}', server_uuid or ''), 'server_required')
        self.connection, self.user = connection, account.split('@')[0]
        self.uuid, self.authorize, self.audit = server_uuid, authorize, audit
        self.attempted, self.finished = False, False
        self.management_autocommit = None

    def management(self):
        rows = query(self.connection, 'SELECT CURRENT_USER() account,DATABASE() db,VERSION() version,'
            '@@server_uuid server_uuid,@@global.log_bin log_bin,'
            '@@global.log_bin_trust_function_creators trust_creators,@@global.binlog_format binlog_format,'
            '@@session.autocommit autocommit')
        fail(len(rows) != 1, 'management_identity_invalid')
        row = rows[0]
        fail(row.get('account') not in ('root@localhost', 'root@127.0.0.1') or row.get('db') is not None or
             not str(row.get('version', '')).startswith('5.7.') or row.get('server_uuid') != self.uuid or
             row.get('autocommit') not in (0, 1), 'management_identity_invalid')
        if self.management_autocommit is None: self.management_autocommit = row['autocommit']
        fail(row['autocommit'] != self.management_autocommit, 'management_identity_invalid')
        return row

    def definition(self):
        rows = query(self.connection, 'SELECT * FROM mysql.user WHERE User=%s', (self.user,))
        fail(len(rows) != 1 or rows[0].get('User') != self.user or rows[0].get('Host') != '127.0.0.1' or
             rows[0].get('plugin') != 'mysql_native_password', 'account_definition_changed')
        return rows[0], grants(query(self.connection, 'SHOW GRANTS FOR %s@%s', (self.user, '127.0.0.1')))

    def assert_state(self, active):
        row, permissions = self.definition()
        expected = {'*.*': {'SUPER', 'PROCESS'}, '`product_scout`.*': {'TRIGGER'}} if active else {}
        allowed = {'Super_priv', 'Process_priv'} if active else set()
        fail(row.get('account_locked') != ('N' if active else 'Y') or permissions != expected or
             any(v != ('Y' if k in allowed else 'N') for k, v in row.items() if k.endswith('_priv')),
             'account_state_unverified')

    def security(self):
        row = self.management()
        fail((row.get('log_bin'), row.get('trust_creators'), row.get('binlog_format')) != (1, 0, 'ROW'),
             'security_settings_changed')

    def statement(self, label, sql):
        self.audit.append(dict(phase='intent', operation=label))
        try: query(self.connection, sql, (self.user, '127.0.0.1'))
        except Exception:
            self.audit.append(dict(phase='unknown', operation=label))
            raise RuntimeError('task_cleanup_dba_maintenance_statement_unknown') from None
        self.audit.append(dict(phase='acknowledged', operation=label))

    def activate(self):
        fail(self.attempted or self.finished, 'no_replay')
        self.authorize()
        self.security()
        self.assert_state(False)
        fail(query(self.connection, 'SELECT ID FROM information_schema.PROCESSLIST WHERE USER=%s', (self.user,)),
             'existing_sessions')
        self.attempted = True
        for label, sql in (
            ('global_super_process', 'GRANT SUPER, PROCESS ON *.* TO %s@%s'),
            ('schema_trigger', 'GRANT TRIGGER ON `product_scout`.* TO %s@%s'),
            ('unlock', 'ALTER USER %s@%s ACCOUNT UNLOCK'),
        ):
            self.authorize()
            self.security()
            self.statement(label, sql)
        self.assert_state(True)
        self.authorize()
        self.audit.append(dict(phase='active_verified'))

    def finish(self):
        fail(self.finished, 'no_replay')
        self.finished = True
        if not self.attempted:
            self.security()
            self.assert_state(False)
            fail(query(self.connection, 'SELECT ID FROM information_schema.PROCESSLIST WHERE USER=%s', (self.user,)),
                 'sessions_still_open_no_kill')
            return dict(status='not_activated', account_safe=True)
        errors = []
        # Cleanup is unconditional on approval/window/audit validity. It cannot grant anything.
        # Bind the same server/account; no reconnect, username substitution or SQL retry.
        self.management()
        for label, sql in (
            ('lock', 'ALTER USER %s@%s ACCOUNT LOCK'),
            ('revoke_all', 'REVOKE ALL PRIVILEGES, GRANT OPTION FROM %s@%s'),
        ):
            try: self.audit.append(dict(phase='cleanup_intent', operation=label))
            except Exception: errors.append('audit_unverified')
            try: query(self.connection, sql, (self.user, '127.0.0.1'))
            except Exception: errors.append(label + '_ack_unknown')
        # Unknown acknowledgments stay unknown even if the actual safe state can be read back.
        self.assert_state(False)
        sessions = query(self.connection, 'SELECT ID FROM information_schema.PROCESSLIST WHERE USER=%s', (self.user,))
        fail(sessions, 'sessions_still_open_no_kill')
        self.security()
        result = dict(status='locked_usage_verified', account_safe=True, unknown_cleanup=errors)
        self.audit.append(dict(phase='closed_verified', **result))
        return result


def epoch(value):
    fail(not isinstance(value, str) or not value.endswith('Z'), 'window_invalid')
    try: return datetime.strptime(value, '%Y-%m-%dT%H:%M:%S.%fZ').replace(tzinfo=timezone.utc).timestamp()
    except ValueError: return datetime.strptime(value, '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=timezone.utc).timestamp()


def load_authorization(binding):
    binding = dict(binding)
    fail(set(binding) != {'buildSha', 'dbaApprovalSha256', 'maintenanceApprovalSha256'} or
         not re.fullmatch(r'[a-f0-9]{40}', binding.get('buildSha', '')) or
         any(not re.fullmatch(r'[a-f0-9]{64}', binding.get(k, '')) for k in ('dbaApprovalSha256', 'maintenanceApprovalSha256')),
         'approval_binding_required')
    prefix = ROOT / 'config' / ('task-rebase-' + binding['buildSha'])
    maintenance_path = Path(str(prefix) + '-dba-maintenance-approval.json')
    dba_path = Path(str(prefix) + '-dba-approval.json')
    maintenance_raw = protected(maintenance_path, binding['maintenanceApprovalSha256'])
    dba_raw = protected(dba_path, binding['dbaApprovalSha256'])
    a, dba = json.loads(maintenance_raw), json.loads(dba_raw)
    expected = {'protocol', 'action', 'production_root', 'build_sha', 'dba_approval_sha256',
        'manager_source_sha256', 'initial_state', 'final_state', 'root_account_management_exception',
        'approval_event_sha256', 'approved_by', 'identity_reference_sha256', 'dba_account',
        'server_uuid', 'window_start', 'window_end'}
    fail(not isinstance(a, dict) or set(a) != expected or not isinstance(dba, dict), 'approval_scope_invalid')
    fail(a.get('protocol') != 'task-dba-maintenance-approval-v1' or
         a.get('action') != 'temporary_project_dba_privileges' or a.get('production_root') != str(ROOT) or
         a.get('build_sha') != binding['buildSha'] or a.get('dba_approval_sha256') != binding['dbaApprovalSha256'] or
         a.get('manager_source_sha256') != MANAGER_SHA or a.get('initial_state') != 'locked_usage_only' or
         not re.fullmatch(r'[a-f0-9]{64}', a.get('identity_reference_sha256', '')) or
         not re.fullmatch(r'scoutops_dba_\d{8}_[a-f0-9]{8}@127\.0\.0\.1', a.get('dba_account', '')) or
         not re.fullmatch(r'[a-f0-9-]{36}', a.get('server_uuid', '')) or
         a.get('final_state') != 'locked_usage_only' or a.get('root_account_management_exception') is not True or
         not re.fullmatch(r'[a-f0-9]{64}', a.get('approval_event_sha256', '')) or
         not re.fullmatch(r'[^\r\n\0]{1,128}', a.get('approved_by', '')) or
         dba.get('protocol') != 'task-dba-rebase-approval-v1' or dba.get('production_root') != str(ROOT) or
         dba.get('action') != 'task_compatibility_dba_rebase' or dba.get('build_sha') != binding['buildSha'] or
         any(a.get(k) != dba.get(k) for k in ('dba_account', 'server_uuid', 'identity_reference_sha256', 'window_start', 'window_end')),
         'approval_scope_invalid')
    reference = ROOT / 'config/scoutops-dba-reference.json'
    raw = protected(reference, a.get('identity_reference_sha256'))
    ref = json.loads(raw)
    fail(ref.get('protocol') != 'scoutops-dba-reference-v1' or ref.get('project_root') != str(ROOT) or
         ref.get('database') != 'product_scout' or ref.get('account') != a.get('dba_account') or
         ref.get('server_uuid') != a.get('server_uuid') or ref.get('state') != 'locked_usage_only' or
         ref.get('port') != 3306 or ref.get('requires_new_migration_window_confirmation') is not True or
         any(ref.get(k) is not False for k in ('global_super', 'global_process', 'schema_trigger')), 'reference_changed')
    start, end = epoch(a.get('window_start')), epoch(a.get('window_end'))
    def authorize():
        fail(not start <= time.time() <= end or start >= end, 'window_expired')
        protected(maintenance_path, binding['maintenanceApprovalSha256'])
        protected(dba_path, binding['dbaApprovalSha256'])
        protected(reference, a['identity_reference_sha256'])
    authorize()
    return a, authorize, end


def management_connection():
    fail(os.name != 'posix' or os.geteuid() != 0 or MANAGER.resolve() != MANAGER or
         digest(MANAGER.read_bytes()) != MANAGER_SHA, 'management_source_unverified')
    os.chdir('/www/server/panel')
    sys.path[:0] = ['/www/server/panel', '/www/server/panel/class']
    import pymysql  # Installed dependency first; never enter panelMysql's auto-install fallback.
    import public
    import panelMysql
    manager = panelMysql.panelMysql()
    fail(manager._panelMysql__Conn() is not True, 'management_authentication_failed')
    return manager._panelMysql__DB_CONN


def wait_for_close(authorize, end, readable=None, readline=None, now=None):
    """Bounded approval recheck in this ephemeral helper; not a scheduled service."""
    readable = readable or (lambda timeout: bool(select.select([sys.stdin], [], [], timeout)[0]))
    readline = readline or (lambda: sys.stdin.readline(1025))
    now = now or time.time
    while True:
        authorize()
        remaining = end - now()
        if remaining <= 0: return
        if not readable(min(5, remaining)): continue
        line = readline()
        if not line: return
        fail(line != '{"action":"close"}\n', 'control_invalid')
        return


def maintenance_main(binding):
    """Fixed action, then pinned files. stdin only accepts close, never SQL or a new action."""
    import fcntl
    a, authorize, end = load_authorization(binding)
    lock = os.open(str(ROOT / 'config/task-dba-maintenance.lock'), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    connection = audit = lifecycle = None
    result = dict(status=False, account_safe=False)
    def interrupted(signum, frame): raise RuntimeError('task_cleanup_dba_maintenance_signal_interrupted')
    signals = (signal.SIGHUP, signal.SIGTERM, signal.SIGINT)
    old_signals = {number: signal.signal(number, interrupted) for number in signals}
    def emit(value): print('SCOUTOPS_DBA_MAINTENANCE=' + json.dumps(value), flush=True)
    try:
        s = os.fstat(lock)
        fail(not stat.S_ISREG(s.st_mode) or s.st_uid != 0 or stat.S_IMODE(s.st_mode) != 0o600 or s.st_nlink != 1,
             'lock_untrusted')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        audit = Audit(ROOT / 'config' / ('task-rebase-' + binding['buildSha'] + '-dba-maintenance.jsonl'))
        audit.append(dict(phase='begin', build_sha=binding['buildSha'], approval_sha256=binding['maintenanceApprovalSha256']))
        authorize()
        connection = management_connection()
        lifecycle = AccountLifecycle(connection, a['dba_account'], a['server_uuid'], authorize, audit)
        lifecycle.activate()
        emit(dict(status='active_verified', build_sha=binding['buildSha']))
        wait_for_close(authorize, end)
    except Exception:
        result['reason'] = 'task_cleanup_dba_maintenance_interrupted'
    finally:
        # A normal SSH hangup/cancel enters cleanup, rather than killing it midway.
        # SIGKILL, host loss or a dead management channel remain unverified, never "safe".
        for number in signals: signal.signal(number, signal.SIG_IGN)
        try:
            if lifecycle is not None: result = lifecycle.finish()
        except Exception:
            result = dict(status=False, account_safe=False, reason='task_cleanup_dba_maintenance_cleanup_unverified')
        finally:
            if connection is not None: connection.close()
            if audit is not None: audit.close()
            os.close(lock)
            for number, handler in old_signals.items(): signal.signal(number, handler)
        emit(result)
