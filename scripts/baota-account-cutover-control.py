"""Bounded BaoTa writer control for the no-backup ScoutOps release."""

import argparse
import json
import pathlib
import runpy

import paramiko



PYTHON_CLEANUP_MODULES = frozenset({"__init__.py", "__main__.py", "completion_receipts.py", "config.py",
    "execution_runner.py", "lease_client.py", "main_loop.py", "playwright_bridge.py", "public_http.py",
    "runtime_client.py", "runtime_transport.py"})
NODE_ONLY_DRAIN_KEYS = frozenset({"in_flight", "scheduler_leases", "profile_leases", "browser_leased",
    "business_leases", "worker_active", "intelligence_active"})


def verify_node_only_cleanup_observation(observed, approved_python_hashes, *, phase, previous=None, now=None):
    """Internal pure gate, not an authorization or a live process probe.

    The fixed coordinator must freshly collect every field, hold its original
    claim pause, and re-run this gate throughout the DB/file preservation work.
    A running Python PID is safe only when no execution/replay can escape Node.
    """
    import datetime
    import re
    import time
    now = time.time() if now is None else now
    def reject(condition):
        if condition:
            raise RuntimeError("task_cleanup_node_only_boundary_unverified")
    def age(value, maximum):
        try:
            stamp = datetime.datetime.fromisoformat(str(value).replace('Z', '+00:00'))
            reject(stamp.tzinfo is None)
            delta = now - stamp.timestamp()
            reject(not 0 <= delta <= maximum)
        except (ValueError, TypeError, OverflowError):
            raise RuntimeError("task_cleanup_node_only_boundary_unverified") from None
    reject(not isinstance(observed, dict) or phase not in {"before", "after"})
    age(observed.get('observed_at'), 5)
    reject(observed.get('root') != '/www/wwwroot/ai选品')
    reject(not isinstance(approved_python_hashes, dict) or set(approved_python_hashes) != PYTHON_CLEANUP_MODULES or
           any(not isinstance(v, str) or not re.fullmatch(r'[a-f0-9]{64}', v) for v in approved_python_hashes.values()) or
           observed.get('python_source_hashes') != approved_python_hashes)
    reject(observed.get('python_api_loopback_4101') is not True)
    for name in ('python_descendants', 'unclassified_project_processes', 'spool_pending_files',
                 'spool_quarantine_files', 'spool_temporary_files'):
        reject(type(observed.get(name)) is not int or observed[name] != 0)
    identity = observed.get('python_identity')
    reject(not isinstance(identity, dict) or set(identity) != {'pid', 'start_ticks'} or
           any(type(v) is not int or v <= 0 for v in identity.values()))
    reject(observed.get('python_count') != 1 or type(observed.get('python_count')) is not int or
           observed.get('python_thread_count') != 1 or type(observed.get('python_thread_count')) is not int)
    connections = observed.get('db_connections')
    reject(not isinstance(connections, dict) or set(connections) != {'node', 'worker', 'python', 'unattributed'} or
           any(type(v) is not int or v < 0 for v in connections.values()) or
           connections['python'] != 0 or connections['unattributed'] != 0 or
           (phase == 'after' and any(connections.values())))
    owner = observed.get('pause_owner')
    reject(not isinstance(owner, str) or not re.fullmatch(r'[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}', owner))
    if phase == 'before':
        reject(previous is not None or type(observed.get('node_count')) is not int or
               type(observed.get('worker_count')) is not int or observed.get('node_count') != 3 or observed.get('worker_count') != 1 or
               observed.get('node_listener') is not True)
        samples = observed.get('drain_samples')
        reject(not isinstance(samples, list) or len(samples) != 4)
        times = []
        for sample in samples:
            reject(not isinstance(sample, dict) or set(sample) != NODE_ONLY_DRAIN_KEYS | {'observed_at'})
            age(sample['observed_at'], 12)
            reject(any(type(sample[k]) is not int or sample[k] != 0 for k in NODE_ONLY_DRAIN_KEYS))
            times.append(datetime.datetime.fromisoformat(sample['observed_at'].replace('Z', '+00:00')).timestamp())
        reject(any(b-a < 1.5 or b-a > 4 for a,b in zip(times, times[1:])))
        age(samples[-1]['observed_at'], 5)
    else:
        reject(not isinstance(previous, dict) or previous != {'python_identity': identity, 'pause_owner': owner})
        reject(type(observed.get('node_count')) is not int or observed['node_count'] != 0 or
               type(observed.get('worker_count')) is not int or observed['worker_count'] != 0 or
               observed.get('node_listener') is not False)
    return {'python_identity': dict(identity), 'pause_owner': owner}

def writer_control_source(action: str, build_sha=None, baseline=None) -> str:
    import re
    start = action in {"activate", "activate_node_only", "resume_baseline", "stop_failed_runtime"}
    if (action not in {"inspect", "quiesce", "quiesce_node_only", "activate", "activate_node_only", "resume_baseline", "stop_failed_runtime"} or
            (start and (not isinstance(build_sha, str) or not re.fullmatch(r"[0-9a-f]{40}", build_sha))) or
            (not start and build_sha is not None) or
            (action == "resume_baseline" and (not isinstance(baseline, dict) or set(baseline) != {"node", "python"}
                                             or not all(type(x) is bool for x in baseline.values()))) or
            (action != "resume_baseline" and baseline is not None)):
        raise ValueError("account_release_invalid_baota_action")
    return f"action={action!r}\nbuild_sha={build_sha!r}\nbaseline={baseline!r}\n" + r'''
import json, os, socket, sys, time
from pathlib import Path

os.chdir('/www/server/panel')
sys.path[:0] = ['/www/server/panel', '/www/server/panel/class']
import public
from projectModel.nodejsModel import main as NodeModel
from projectModel.pythonModel import main as PythonModel

root = Path('/www/wwwroot/ai选品')
if root.is_symlink() or root.resolve(strict=True) != root or not root.is_dir():
    raise RuntimeError('account_release_invalid_project_root')

projects = {'node': ('ai选品', 'Node', 'backend'), 'python': ('ai选品-python', 'Python', 'python')}
site = public.M('sites').where('id=?', (29,)).find()
frontend = root / 'frontend'
if (not isinstance(site, dict) or site.get('name') != 'midouai.medouai.com'
        or site.get('project_type') not in {'PHP', 'HTML'} or site.get('path') != str(frontend)
        or frontend.is_symlink() or frontend.resolve(strict=True) != frontend or not frontend.is_dir()):
    raise RuntimeError('account_release_invalid_site_identity')
for name, kind, folder in projects.values():
    row = public.M('sites').where('name=?', (name,)).find()
    child = root / folder
    if (not isinstance(row, dict) or row.get('project_type') != kind or row.get('path') != str(child)
            or child.is_symlink() or child.resolve(strict=True) != child or not child.is_dir()):
        raise RuntimeError('account_release_invalid_writer_identity')

backup_task_status = {}
for task_id in (5, 12):
    row = public.M('crontab').where('id=?', (task_id,)).find()
    if not isinstance(row, dict) or str(row.get('status')) not in {'0', '1'}:
        raise RuntimeError('account_release_backup_task_status_unknown')
    backup_task_status[str(task_id)] = int(row['status'])

def observe():
    counts = {'node': 0, 'python': 0}
    worker_processes = 0
    node_markers = (b'apps/backend/dist/server.js', b'apps/api/dist/server.js', b'apps/worker/dist/index.js')
    for proc in Path('/proc').iterdir():
        if not proc.name.isdecimal():
            continue
        try:
            command = (proc / 'cmdline').read_bytes().split(b'\0')
            if len(command) < 2 or not command[0]:
                continue
            cwd = Path(os.readlink(str(proc / 'cwd')))
        except (FileNotFoundError, ProcessLookupError):
            continue
        except PermissionError:
            raise RuntimeError('account_release_process_inventory_incomplete') from None
        args = command[1:]
        belongs = cwd == root or root in cwd.parents or any(str(root).encode() + b'/' in arg for arg in args)
        if not belongs:
            continue
        if any(any(arg == marker or arg.endswith(b'/' + marker) for marker in node_markers) for arg in args):
            counts['node'] += 1
        if any(arg == node_markers[-1] or arg.endswith(b'/' + node_markers[-1]) for arg in args):
            worker_processes += 1
        if any(arg == b'scoutops_crawler' or arg.endswith(b'/scoutops_crawler/__main__.py') for arg in args):
            counts['python'] += 1
    with socket.socket() as sock:
        sock.settimeout(1)
        node_listener = sock.connect_ex(('127.0.0.1', 4101)) == 0
    return {'writers': counts, 'node_listener': node_listener, 'worker_processes': worker_processes}

def panel_action(model, method, key):
    name = projects[key][0]
    request = public.dict_obj()
    request.project_name = name
    request.name = name
    response = getattr(model, method)(request)
    if not isinstance(response, dict) or not response.get('status'):
        messages = {str(response.get(field, '')) for field in ('msg', 'error_msg', 'data')} if isinstance(response, dict) else set()
        if method.lower().startswith('start') or not messages.intersection({'项目未启动', 'already stopped'}):
            raise RuntimeError('account_release_panel_action_' + key + '_failed')

methods = {
    'node_stop': callable(getattr(NodeModel, 'stop_project', None)),
    'python_stop': callable(getattr(PythonModel, 'StopProject', None)),
    'node_start': callable(getattr(NodeModel, 'start_project', None)),
    'python_start': callable(getattr(PythonModel, 'StartProject', None)),
}
before = observe()
after = before
if action == 'quiesce':
    if (any(backup_task_status.values()) or not (methods['node_stop'] and methods['python_stop'])
            or not callable(globals().get('verify_final_drain'))):
        raise RuntimeError('account_release_writer_shutdown_preflight_failed')
    panel_action(PythonModel(), 'StopProject', 'python')
    verify_final_drain()
    panel_action(NodeModel(), 'stop_project', 'node')
    deadline = time.monotonic() + 45
    after = observe()
    while any(after['writers'].values()) or after['node_listener']:
        if time.monotonic() >= deadline:
            raise RuntimeError('account_release_writers_still_active')
        time.sleep(1)
        after = observe()

if action == 'quiesce_node_only':
    verify = globals().get('verify_node_only_boundary')
    if (any(backup_task_status.values()) or not methods['node_stop'] or
            before['writers']['python'] != 1 or before['writers']['node'] != 3 or
            before['worker_processes'] != 1 or not before['node_listener'] or not callable(verify)):
        raise RuntimeError('task_cleanup_node_only_preflight_failed')
    identity = verify('before', None)
    if (not isinstance(identity, dict) or set(identity) != {'python_identity', 'pause_owner'} or
            not isinstance(identity['python_identity'], dict) or
            set(identity['python_identity']) != {'pid', 'start_ticks'} or
            any(type(v) is not int or v <= 0 for v in identity['python_identity'].values()) or
            not isinstance(identity['pause_owner'], str) or len(identity['pause_owner']) != 36):
        raise RuntimeError('task_cleanup_node_only_identity_missing')
    panel_action(NodeModel(), 'stop_project', 'node')
    deadline = time.monotonic() + 45
    after = observe()
    while after['writers']['node'] or after['node_listener']:
        if time.monotonic() >= deadline:
            raise RuntimeError('task_cleanup_node_only_still_active')
        time.sleep(1)
        after = observe()
    if after['writers']['python'] != 1 or verify('after', identity) != identity:
        raise RuntimeError('task_cleanup_python_identity_changed')


def verify_installed_retired_identity():
    release = root / 'config/release.env'
    if release.is_symlink() or not release.is_file():
        raise RuntimeError('account_release_installed_identity_missing')
    lines = release.read_text(encoding='utf-8').splitlines()
    for key, expected in [('BUILD_SHA', build_sha), ('ACCOUNT_SCOPE_MODE', 'retired'),
                          ('RELEASE_SOURCE_MIGRATION_VERSION', '0197_retire_tenancy_roots.up.sql')]:
        if [line for line in lines if line.startswith(key + '=')] != [key + '=' + expected]:
            raise RuntimeError('account_release_installed_identity_mismatch')

if action == 'stop_failed_runtime':
    verify_installed_retired_identity()
    if (any(backup_task_status.values()) or not methods['node_stop'] or
            before['writers']['python'] or before['worker_processes'] or before['node_listener']):
        raise RuntimeError('account_release_failed_runtime_stop_not_safe')
    if before['writers']['node']:
        panel_action(NodeModel(), 'stop_project', 'node')
    deadline = time.monotonic() + 45
    after = observe()
    while any(after['writers'].values()) or after['node_listener']:
        if time.monotonic() >= deadline:
            raise RuntimeError('account_release_writers_still_active')
        time.sleep(1)
        after = observe()

if action in {'activate', 'activate_node_only'}:
    # Internal use only, after DB and runtime install evidence from the same release.
    from http.client import HTTPConnection, HTTPException
    verify_installed_retired_identity()
    node_only = action == 'activate_node_only'
    if node_only:
        verify_resume = globals().get('verify_node_only_resume_boundary')
        if (any(backup_task_status.values()) or not methods['node_start'] or before['writers']['node'] or
                before['worker_processes'] or before['node_listener'] or before['writers']['python'] != 1 or
                not callable(verify_resume)):
            raise RuntimeError('task_cleanup_node_only_activation_unverified')
        resume_identity = verify_resume('before', None)
        if (not isinstance(resume_identity, dict) or set(resume_identity) != {'python_identity', 'pause_owner'} or
                not isinstance(resume_identity['python_identity'], dict) or
                set(resume_identity['python_identity']) != {'pid', 'start_ticks'} or
                any(type(v) is not int or v <= 0 for v in resume_identity['python_identity'].values()) or
                not isinstance(resume_identity['pause_owner'], str) or len(resume_identity['pause_owner']) != 36):
            raise RuntimeError('task_cleanup_node_only_identity_missing')
    elif (any(backup_task_status.values()) or not all(methods.values()) or
            any(before['writers'].values()) or before['node_listener']):
        raise RuntimeError('account_release_activation_not_quiesced')
    panel_action(NodeModel(), 'start_project', 'node')
    def api_get(route):
        connection = HTTPConnection('127.0.0.1', 4101, timeout=2)
        try:
            connection.request('GET', '/api/v1' + route, headers={'Accept': 'application/json'})
            response = connection.getresponse()
            return response.status, json.loads(response.read(65536))
        finally:
            connection.close()

    deadline = time.monotonic() + 60
    healthy = False
    while time.monotonic() < deadline:
        try:
            version_code, version = api_get('/health/version')
            ready_code, body = api_get('/health/ready')
            current = version.get('data', {}).get('build_sha')
            readiness = body.get('data', {}).get('status') or body.get('status')
            healthy = version_code == ready_code == 200 and current == build_sha and readiness in ('ready', 'healthy')
            if healthy:
                break
        except (OSError, ValueError, AttributeError, HTTPException):
            pass
        time.sleep(1)
    if not healthy:
        raise RuntimeError('account_release_new_node_not_ready')
    # A healthy process with the expected SHA can still be wired in legacy mode.
    # Check only read endpoints on the fixed Node listener before starting a writer.
    try:
        code, session = api_get('/auth/session-status')
        status = session.get('data', {})
        if code != 200 or status.get('authenticated') is not False or status.get('account_rehearsal') is not True:
            raise RuntimeError('account_release_node_scope_unverified')
        for route in ('/org/memberships', '/org/admin/summary'):
            code, body = api_get(route)
            if code != 404 or body.get('error', {}).get('code') != 'route_not_found':
                raise RuntimeError('account_release_legacy_route_still_registered')
    except (OSError, ValueError, AttributeError, HTTPException):
        raise RuntimeError('account_release_node_scope_unverified') from None
    if not node_only:
        panel_action(PythonModel(), 'StartProject', 'python')
    deadline = time.monotonic() + 30
    after = observe()
    while not after['writers']['node'] or not after['writers']['python'] or not after['node_listener']:
        if time.monotonic() >= deadline:
            raise RuntimeError('account_release_new_writers_not_running')
        time.sleep(1)
        after = observe()
    if node_only and (after['writers']['python'] != 1 or after['writers']['node'] != 3 or
                      after['worker_processes'] != 1 or verify_resume('after', resume_identity) != resume_identity):
        raise RuntimeError('task_cleanup_node_only_activation_boundary_changed')

if action == 'resume_baseline':
    release = root / 'config/release.env'
    if release.is_symlink() or not release.is_file():
        raise RuntimeError('account_release_baseline_identity_missing')
    lines = release.read_text(encoding='utf-8').splitlines()
    if ([line for line in lines if line.startswith('BUILD_SHA=')] != ['BUILD_SHA=' + build_sha] or
            [line for line in lines if line.startswith('RELEASE_SOURCE_MIGRATION_VERSION=')] !=
            ['RELEASE_SOURCE_MIGRATION_VERSION=0076_collection_backlog_cancellation.up.sql'] or
            'ACCOUNT_SCOPE_MODE=retired' in lines):
        raise RuntimeError('account_release_baseline_identity_mismatch')
    if baseline['node'] and not (before['writers']['node'] or before['node_listener']):
        panel_action(NodeModel(), 'start_project', 'node')
    if baseline['python'] and not before['writers']['python']:
        panel_action(PythonModel(), 'StartProject', 'python')
    deadline = time.monotonic() + 45
    after = observe()
    while ((baseline['node'] and not (after['writers']['node'] and after['node_listener'])) or
           (baseline['python'] and not after['writers']['python'])):
        if time.monotonic() >= deadline:
            raise RuntimeError('account_release_baseline_resume_not_ready')
        time.sleep(1)
        after = observe()

print('SCOUTOPS_RESULT=' + json.dumps({'status': True, 'action': action, 'before': before, 'after': after,
    'backup_tasks': backup_task_status, 'panel_methods': methods,
    **({'account_routes_verified': True} if action in {'activate', 'activate_node_only'} else {})}, sort_keys=True))
'''


def main() -> None:
    parser = argparse.ArgumentParser(description="Inspect the fixed ScoutOps BaoTa writer boundary over SSH")
    parser.add_argument("--inspect", action="store_true", required=True)
    parser.parse_args()
    deploy = runpy.run_path(str(pathlib.Path(__file__).with_name("deploy-baota.py")))
    with paramiko.SSHClient() as client:
        client.load_host_keys(str(pathlib.Path.home() / ".ssh" / "known_hosts"))
        client.set_missing_host_key_policy(paramiko.RejectPolicy())
        client.connect(deploy["HOST"], port=22, username=deploy["SSH_USER"],
                       password=deploy["read_windows_credential"](), allow_agent=False,
                       look_for_keys=False, timeout=12)
        print(json.dumps(deploy["remote_python"](client, writer_control_source("inspect"), timeout=25)))


if __name__ == "__main__":
    main()
