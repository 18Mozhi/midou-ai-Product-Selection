"""Explicit acknowledged-purge runtime-only reservation, with no grants and no DDL replay."""
import datetime
import hashlib
import json
import os
import re
import stat
import threading
from pathlib import Path

ROOT = Path('/www/wwwroot/ai选品')
KEYS = {'source','manifest_sha256','preflight','cleanup_approval','runtime_approval_template'}
def fail(bad,why):
    if bad: raise RuntimeError('task_cleanup_purged_runtime_' + why)

def validate_templates(t,build,manifest):
    fail(not isinstance(t,dict) or set(t)!=KEYS or t.get('source')!=build or t.get('manifest_sha256')!=manifest or
         not re.fullmatch(r'[a-f0-9]{40}',build or '') or not re.fullmatch(r'[a-f0-9]{64}',manifest or ''),'template_invalid')
    a=t.get('runtime_approval_template',{});c=t.get('cleanup_approval',{})
    fail(a.get('protocol')!='task-purged-runtime-approval-v1' or a.get('action')!='task_purged_runtime_only' or
         a.get('production_root')!=ROOT.as_posix() or a.get('build_sha')!=build or
         c.get('protocol')!='task-cleanup-approval-v1' or c.get('build_sha')!=build or
         c.get('actions')!=['compatibility','purge_history','node_only_restart'] or
         any(a.get(k)!=c.get(k) for k in ['window_start','window_end']), 'approval_scope_invalid')
    return json.loads(json.dumps(t))

def protected(path,sha):
    p=Path(path)
    fail(p.parent!=ROOT/'config' or not re.fullmatch(r'[a-f0-9]{64}',sha or ''),'provenance_path_invalid')
    s=p.lstat()
    fail(not stat.S_ISREG(s.st_mode) or s.st_uid!=os.geteuid() or stat.S_IMODE(s.st_mode)!=0o600 or s.st_nlink!=1 or p.resolve()!=p or s.st_size>16*1024*1024,'provenance_untrusted')
    raw=p.read_bytes();fail(hashlib.sha256(raw).hexdigest()!=sha,'provenance_changed');return raw

def assert_account_closed(maintenance,approval):
    """Existing verified native manager used ONLY for read-only account metadata."""
    item=approval['provenance']['maintenance_approval']
    prior=json.loads(protected(item['path'],item['sha256']))
    ref=json.loads(protected(ROOT/'config/scoutops-dba-reference.json',prior['identity_reference_sha256']))
    fail(ref.get('project_root')!=ROOT.as_posix() or ref.get('protocol')!='scoutops-dba-reference-v1' or
         ref.get('database')!='product_scout' or ref.get('account')!=prior.get('dba_account') or
         ref.get('server_uuid')!=prior.get('server_uuid') or ref.get('state')!='locked_usage_only','own_account_reference_changed')
    connection=maintenance['management_connection']();original=maintenance['query']
    def read(conn,sql,params=()):
        fail(not sql.startswith(('SELECT ','SHOW ')),'account_readonly_required')
        return original(conn,sql,params)
    maintenance['query']=read
    try:
        life=maintenance['AccountLifecycle'](connection,ref['account'],ref['server_uuid'],lambda:None,None)
        life.security();life.assert_state(False)
        fail(bool(read(connection,'SELECT ID FROM information_schema.PROCESSLIST WHERE USER=%s',(ref['account'].split('@')[0],))),'account_sessions_present')
        return dict(locked=True,usage_only=True,dedicated_sessions=0,security_unchanged=True)
    finally:
        maintenance['query']=original;connection.close()

def bind_receipts(steps,op,t,c,common):
    t=validate_templates(t,steps.build_sha,t['manifest_sha256']);a=t['runtime_approval_template']
    record=a['provenance']['purge_audit']
    rows=[json.loads(line) for line in protected(record['path'],record['sha256']).splitlines()]
    owner=rows[0].get('pause_owner')
    fail(not re.fullmatch(r'[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}',owner or ''),'old_owner_invalid')
    steps.claim_drain.owner=owner
    binding=dict(pristineSchema=op['pristine_schema'],expectedSchemaSha256=op['schema_sha256'],
        identity=dict(python_identity=op['python_identity'],pause_owner=owner),pythonHashes=op['python_hashes'],
        accountPlanSha=steps.plan,sealedRecords=op['sealed_records'],manifestSha256=t['manifest_sha256'],
        moduleChangesSha256=c['task_cleanup_changes_sha'](op['changes']),releaseBeforeSha256=op['release_before_sha256'],coordinatorPid=os.getpid())
    prefix=ROOT/'config'/('task-purged-runtime-'+steps.build_sha)
    preflight=common['write_receipt'](ROOT/'config'/('task-cleanup-preflight-'+steps.build_sha+'.json'),t['preflight'])
    fail(preflight['sha256']!=t['cleanup_approval'].get('preflight_sha256'),'preflight_changed')
    cleanup=common['write_receipt'](ROOT/'config'/('task-cleanup-approval-'+steps.build_sha+'.json'),t['cleanup_approval'])
    post=dict(a,boundary_sha256=common['js_hash'](binding),cleanup_approval_sha256=cleanup['sha256'])
    receipt=common['write_receipt'](str(prefix)+'-approval.json',post)
    return dict(status='purged_runtime_receipts_reserved',build_sha=steps.build_sha,coordinator_pid=os.getpid(),pause_owner=owner,
        cleanup_approval_sha256=cleanup['sha256'],runtime_approval_sha256=receipt['sha256'],files=[preflight,cleanup,receipt])

def run_reserved(args,contents,templates,common,maintenance):
    # Explicit entry only; data cannot select DBA/rebase action or grant privileges.
    fail(args.get('task_cleanup_purged_runtime') is not True or args.get('task_cleanup_completed') or args.get('task_cleanup_rebase') or args.get('task_cleanup_dba_rebase'),'explicit_action_required')
    ns={}
    for name,content in contents.items():
        module={'__name__':'account_release_'+name};exec(compile(content,name,'exec'),module);ns[name]=module
    c=ns['coordinator'];steps=c['BaoTaRelease'](args,ns)
    op=c['validate_task_cleanup_operation'](args['operation'],steps.build_sha)
    steps.task_cleanup_purged_runtime=True;steps.sealed_records=op['sealed_records']
    finished=threading.Event()
    def heartbeat():
        while not finished.wait(30):print('SCOUTOPS_PURGED_RUNTIME_HEARTBEAT='+json.dumps(dict(coordinator_pid=os.getpid(),phase=steps.phase)),flush=True)
    try:
        with steps.lock(allow_existing=True):
            ready=bind_receipts(steps,op,templates,c,common)
            fail(ready['cleanup_approval_sha256']!=args['approval_sha'],'cleanup_approval_changed')
            print('SCOUTOPS_PURGED_RUNTIME_RESERVED='+json.dumps(ready),flush=True)
            a=templates['runtime_approval_template'];end=datetime.datetime.fromisoformat(a['window_end'].replace('Z','+00:00')).timestamp()
            common['wait_execute'](end)
            steps.task_cleanup_purged_runtime_approval_sha=ready['runtime_approval_sha256']
            prior=a['provenance']['completed_approval']
            previous=json.loads(protected(prior['path'],prior['sha256']))
            steps.task_cleanup_completed_runtime_journal_sha=previous['provenance']['runtime_journal']['sha256']
            steps.task_cleanup_live_owner=dict(a['runtime_owner'])
            # Before staging/mutation, verify dedicated identity remains closed. No DCL.
            account=assert_account_closed(maintenance,previous)
            steps.stage_task_cleanup(completed=True)
            fail(steps.staged_manifest_sha!=templates['manifest_sha256'],'manifest_changed')
            steps.prepare_task_cleanup_boundary(op['python_hashes'],op['python_identity'])
            worker=threading.Thread(target=heartbeat);worker.daemon=True;worker.start()
            result=c['coordinate_purged_task_runtime_release'](steps,op['pristine_schema'],op['schema_sha256'],op['changes'],
                op['release_before_sha256'],args['approval_sha'],ready['pause_owner'],a['pause_sha256'])
            result['dba_account']=account
            try:result['cleanup']=steps.cleanup_task_cleanup()
            except Exception:result['cleanup']=dict(status='retained_requires_review')
    except Exception as error:
        reason=str(error);result=dict(status=False,phase=steps.phase,reason=reason if re.fullmatch(r'(?:account_|task_cleanup_)[a-zA-Z0-9_]+',reason) else 'task_cleanup_purged_runtime_failed')
    finally:finished.set()
    print('SCOUTOPS_RESULT='+json.dumps(result),flush=True)
