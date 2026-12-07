"""Bind approval receipts to one live coordinator BEFORE privilege activation/upload.

No SQL, service control, upload or migration happens during reservation. The later
execute frame runs the unchanged official coordinator on this SAME PID/owner.
"""
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import select
import stat
import subprocess
import sys
import time
import threading

ROOT = Path('/www/wwwroot/ai\u9009\u54c1')
NODE = '/www/server/nodejs/v20.19.6/bin/node'
KEYS = {'source', 'manifest_sha256', 'definitions', 'preflight', 'cleanup_approval',
        'rebase_approval_template', 'dba_approval_template', 'maintenance_approval_template'}


def digest(raw): return hashlib.sha256(raw).hexdigest()
def encode(value): return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')) + '\n').encode()
def fail(value, reason):
    if value: raise RuntimeError('task_cleanup_dba_reserved_' + reason)


def validate_templates(templates, build, manifest_sha):
    fail(not isinstance(templates, dict) or set(templates) != KEYS or templates.get('source') != build or
         templates.get('manifest_sha256') != manifest_sha or not re.fullmatch(r'[a-f0-9]{40}', build or '') or
         not re.fullmatch(r'[a-f0-9]{64}', manifest_sha or ''), 'template_binding_invalid')
    fail(any(not isinstance(templates[k], dict) for k in KEYS - {'source', 'manifest_sha256'}),
         'template_shape_invalid')
    scopes = [('cleanup_approval', 'task-cleanup-approval-v1', None),
              ('rebase_approval_template', 'task-rebase-approval-v2', 'task_compatibility_rebase'),
              ('dba_approval_template', 'task-dba-rebase-approval-v1', 'task_compatibility_dba_rebase'),
              ('maintenance_approval_template', 'task-dba-maintenance-approval-v1', 'temporary_project_dba_privileges')]
    first = templates['rebase_approval_template']
    for name, protocol, action in scopes:
        item = templates[name]
        fail(item.get('protocol') != protocol or item.get('production_root') != ROOT.as_posix() or
             item.get('build_sha') != build or (action is not None and item.get('action') != action) or
             any(item.get(k) != first.get(k) for k in ('window_start', 'window_end')), 'approval_scope_invalid')
    try:
        fail(any(not isinstance(first.get(k), str) or not first[k].endswith('Z')
                 for k in ('window_start', 'window_end')), 'window_invalid')
        start = datetime.datetime.fromisoformat(first['window_start'].replace('Z', '+00:00')).timestamp()
        end = datetime.datetime.fromisoformat(first['window_end'].replace('Z', '+00:00')).timestamp()
    except (ValueError, TypeError, KeyError): raise RuntimeError('task_cleanup_dba_reserved_window_invalid') from None
    fail(not start <= time.time() <= end or start >= end, 'window_expired')
    return json.loads(json.dumps(templates))


def write_receipt(path, value, ordered=False):
    path = Path(path)
    fail(path.parent != ROOT / 'config', 'fixed_path_required')
    for parent in (ROOT, path.parent):
        s = parent.lstat()
        fail(not stat.S_ISDIR(s.st_mode) or s.st_uid != os.geteuid() or s.st_mode & 0o022 or parent.resolve() != parent,
             'parent_untrusted')
    raw = (json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n').encode() if ordered else encode(value)
    fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as out:
        out.write(raw); out.flush(); os.fsync(out.fileno())
    s = path.lstat()
    fail(not stat.S_ISREG(s.st_mode) or s.st_uid != os.geteuid() or s.st_nlink != 1 or
         stat.S_IMODE(s.st_mode) != 0o600 or path.read_bytes() != raw, 'receipt_readback_failed')
    directory = os.open(str(path.parent), os.O_RDONLY | os.O_DIRECTORY)
    try: os.fsync(directory)
    finally: os.close(directory)
    return dict(path=str(path), sha256=digest(raw), bytes=len(raw))


def js_hash(value):
    p = subprocess.run([NODE, '--input-type=module', '-e',
        "import fs from 'node:fs';import {createHash} from 'node:crypto';console.log(createHash('sha256').update(JSON.stringify(JSON.parse(fs.readFileSync(0,'utf8')))).digest('hex'));"],
        input=json.dumps(value, ensure_ascii=False).encode(), capture_output=True, timeout=20)
    fail(p.returncode != 0, 'binding_hash_failed')
    answer = p.stdout.decode().strip()
    fail(not re.fullmatch(r'[a-f0-9]{64}', answer), 'binding_hash_invalid')
    return answer


def bind_receipts(steps, operation, templates, coordinator):
    t = validate_templates(templates, steps.build_sha, templates['manifest_sha256'])
    changes_sha = coordinator['task_cleanup_changes_sha'](operation['changes'])
    binding = dict(pristineSchema=operation['pristine_schema'], expectedSchemaSha256=operation['schema_sha256'],
        identity=dict(python_identity=operation['python_identity'], pause_owner=steps.claim_drain.owner),
        pythonHashes=operation['python_hashes'], accountPlanSha=steps.plan, sealedRecords=operation['sealed_records'],
        manifestSha256=t['manifest_sha256'], moduleChangesSha256=changes_sha,
        releaseBeforeSha256=operation['release_before_sha256'], coordinatorPid=os.getpid())
    prefix = ROOT / 'config' / ('task-rebase-' + steps.build_sha)
    opts = operation['rebase_options']
    execution = dict(new_journal_path=str(prefix) + '-compatibility.jsonl', evidence_root=str(ROOT / 'runtime/evidence'),
        action='task_compatibility_rebase', build_sha=steps.build_sha, schema_sha256=operation['schema_sha256'],
        original_journal_sha256=opts['reconciliationInput']['expectedJournalSha256'],
        original_forward_sha256=opts['reconciliationInput']['expectedForwardSha256'],
        replacement_forward_sha256=opts['expectedReplacementForwardSha256'],
        before_definitions_sha256=opts['expectedBeforeDefinitionsSha256'],
        after_definitions_sha256=opts['expectedAfterDefinitionsSha256'])
    defs = write_receipt(str(prefix) + '-definitions.json', t['definitions'], ordered=True)
    preflight = write_receipt(ROOT / 'config' / ('task-cleanup-preflight-' + steps.build_sha + '.json'), t['preflight'])
    fail(preflight['sha256'] != t['cleanup_approval'].get('preflight_sha256'), 'preflight_changed')
    cleanup = write_receipt(ROOT / 'config' / ('task-cleanup-approval-' + steps.build_sha + '.json'), t['cleanup_approval'])
    core = dict(t['rebase_approval_template'], binding_sha256=js_hash(execution), boundary_sha256=js_hash(binding),
                definition_snapshots_sha256=defs['sha256'])
    core_record = write_receipt(str(prefix) + '-approval.json', core)
    dba = dict(t['dba_approval_template'], core_approval_sha256=core_record['sha256'])
    dba_record = write_receipt(str(prefix) + '-dba-approval.json', dba)
    maintenance = dict(t['maintenance_approval_template'], dba_approval_sha256=dba_record['sha256'])
    maintenance_record = write_receipt(str(prefix) + '-dba-maintenance-approval.json', maintenance)
    # The actual policy loaders still validate all scopes/windows/files before mutation.
    return dict(status='dba_receipts_reserved', build_sha=steps.build_sha, coordinator_pid=os.getpid(),
        pause_owner=steps.claim_drain.owner, boundary_sha256=core['boundary_sha256'],
        cleanup_approval_sha256=cleanup['sha256'], rebase_approval_sha256=core_record['sha256'],
        dba_approval_sha256=dba_record['sha256'], maintenance_approval_sha256=maintenance_record['sha256'],
        files=[defs, preflight, cleanup, core_record, dba_record, maintenance_record])


def wait_execute(end, readable=None, readline=None):
    readable = readable or (lambda timeout: bool(select.select([sys.stdin], [], [], timeout)[0]))
    readline = readline or (lambda: sys.stdin.readline(129))
    remaining = end - time.time()
    fail(remaining <= 0 or not readable(remaining), 'window_expired')
    fail(readline() != '{"action":"execute"}\n', 'execute_frame_required')


def run_reserved(args, contents, templates):
    # Fixed reserved-DBA action is selected by local CLI before loading template data.
    fail(args.get('task_cleanup') is not True or args.get('task_cleanup_rebase') is not True or
         args.get('task_cleanup_dba_rebase') is not True, 'explicit_action_required')
    namespaces = {}
    for name, content in contents.items():
        module = {'__name__': 'account_release_' + name}
        exec(compile(content, name, 'exec'), module)
        namespaces[name] = module
    c = namespaces['coordinator']
    steps = c['BaoTaRelease'](args, namespaces)
    op = c['validate_task_cleanup_operation'](args['operation'], steps.build_sha, allow_rebase=True)
    steps.task_cleanup_rebase = True
    steps.task_cleanup_dba_rebase = True
    steps.task_cleanup_rebase_options = op['rebase_options']
    steps.sealed_records = op['sealed_records']
    result = None
    finished = threading.Event()
    def heartbeat():
        while not finished.wait(30):
            print('SCOUTOPS_DBA_HEARTBEAT=' + json.dumps(dict(coordinator_pid=os.getpid(), phase=steps.phase)), flush=True)
    worker = None
    try:
        with steps.lock(allow_existing=True):
            steps.verify_task_cleanup_baseline_journal()
            ready = bind_receipts(steps, op, templates, c)
            fail(ready['cleanup_approval_sha256'] != args['approval_sha'], 'cleanup_approval_changed')
            print('SCOUTOPS_DBA_RESERVED=' + json.dumps(ready), flush=True)
            end_text = templates['maintenance_approval_template']['window_end']
            end = datetime.datetime.fromisoformat(end_text.replace('Z', '+00:00')).timestamp()
            wait_execute(end)
            steps.task_cleanup_rebase_approval_sha = ready['rebase_approval_sha256']
            steps.task_cleanup_dba_approval_sha = ready['dba_approval_sha256']
            steps.stage_task_cleanup()
            fail(steps.staged_manifest_sha != templates['manifest_sha256'], 'staged_manifest_changed')
            steps.prepare_task_cleanup_boundary(op['python_hashes'], op['python_identity'])
            actual = dict(pristineSchema=op['pristine_schema'], expectedSchemaSha256=op['schema_sha256'],
                identity=dict(python_identity=steps.task_cleanup_boundary.python_identity, pause_owner=steps.claim_drain.owner),
                pythonHashes=steps.task_cleanup_boundary.hashes, accountPlanSha=steps.plan, sealedRecords=op['sealed_records'],
                manifestSha256=steps.staged_manifest_sha, moduleChangesSha256=c['task_cleanup_changes_sha'](op['changes']),
                releaseBeforeSha256=op['release_before_sha256'], coordinatorPid=os.getpid())
            fail(js_hash(actual) != ready['boundary_sha256'], 'live_boundary_changed')
            worker = threading.Thread(target=heartbeat); worker.daemon = True; worker.start()
            result = c['coordinate_task_cleanup_release'](steps, op['pristine_schema'], op['schema_sha256'],
                op['changes'], op['release_before_sha256'], args['approval_sha'], rebase=True)
            try: result['cleanup'] = steps.cleanup_task_cleanup()
            except Exception: result['cleanup'] = dict(status='retained_requires_review')
    except Exception as error:
        reason = str(error)
        result = dict(status=False, phase=steps.phase,
            reason=reason if re.fullmatch(r'(?:account_|task_cleanup_)[a-zA-Z0-9_]+', reason) else 'task_cleanup_dba_reserved_failed')
    finally: finished.set()
    print('SCOUTOPS_RESULT=' + json.dumps(result), flush=True)
