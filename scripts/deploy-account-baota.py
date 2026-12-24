"""Coordinated, no-backup account-scope production release through fixed-host SSH."""

import argparse
import base64
import contextlib
import hashlib
from http.client import HTTPSConnection
import json
import pathlib
import re
import runpy
import shlex
import shutil
import subprocess
import tempfile
import time
import zlib

import paramiko

ACCOUNT_RELEASE_BASELINE_MIGRATION = "0076_collection_backlog_cancellation.up.sql"

SOURCES = {
    "package": "account-release-package.py",
    "install": "baota-account-runtime-install.py",
    "stage": "baota-account-release-stage.py",
    "control": "baota-account-cutover-control.py",
    "drain": "baota-account-claim-drain.py",
    "coordinator": "baota-account-release-coordinator.py",
    "task_boundary": "baota-task-cleanup-boundary.py",
}


def remote_source(scripts, args):
    contents = {key: (scripts / name).read_text(encoding="utf-8") for key, name in SOURCES.items()}
    return "contents=" + repr(contents) + "\nargs=" + repr(args) + r'''
import json,re
namespaces={}
for name, content in contents.items():
    module={"__name__":"account_release_" + name}
    exec(compile(content, name, "exec"), module)
    namespaces[name]=module
c=namespaces["coordinator"]
steps=c["BaoTaRelease"](args,namespaces)
try:
    suffix=bool(args.get("interrupted"))
    with steps.lock(allow_existing=suffix or args.get("task_cleanup") is True):
        if args.get("task_cleanup"):
            if suffix or args.get("runtime_recovery"):
                raise RuntimeError("task_cleanup_legacy_route_conflict")
            rebase=args.get("task_cleanup_rebase") is True
            dba=args.get("task_cleanup_dba_rebase") is True
            if dba and (not rebase or not re.fullmatch(r"[a-f0-9]{64}",args.get("dba_approval_sha") or "")):
                raise RuntimeError("task_cleanup_dba_action_binding_required")
            operation=c["validate_task_cleanup_operation"](args["operation"],steps.build_sha,allow_rebase=rebase)
            if rebase:
                if not re.fullmatch(r"[a-f0-9]{64}",args.get("rebase_approval_sha") or ""):
                    raise RuntimeError("task_cleanup_rebase_approval_required")
                steps.task_cleanup_rebase=True
                steps.task_cleanup_rebase_options=operation["rebase_options"]
                steps.task_cleanup_rebase_approval_sha=args["rebase_approval_sha"]
                if dba:
                    steps.task_cleanup_dba_rebase=True
                    steps.task_cleanup_dba_approval_sha=args["dba_approval_sha"]
            steps.sealed_records=operation["sealed_records"]
            steps.verify_task_cleanup_baseline_journal()
            steps.stage_task_cleanup()
            steps.prepare_task_cleanup_boundary(operation["python_hashes"],operation["python_identity"])
            result=c["coordinate_task_cleanup_release"](steps,operation["pristine_schema"],operation["schema_sha256"],
                operation["changes"],operation["release_before_sha256"],args["approval_sha"],rebase=rebase)
            try:
                result["cleanup"]=steps.cleanup_task_cleanup()
            except Exception as cleanup_error:
                result["cleanup"]={"status":"retained_requires_review","reason":type(cleanup_error).__name__,
                    "paths":[str(steps.stage_path),str(steps.upload)]}
        elif args.get("runtime_recovery"):
            result=c["coordinate_installed_runtime_recovery"](steps,args["interrupted"],args["interrupted_plan"])
        elif suffix:
            result=c["coordinate_evidence_suffix"](steps,args["interrupted"],args["interrupted_plan"])
        else:
            result=c["coordinate_account_release"](steps)
except Exception as exc:
    import re
    reason=str(exc)
    result={"status":False,"phase":steps.phase,"reason":reason if re.fullmatch(r"(?:account_|task_cleanup_)[A-Za-z0-9_]+",reason) else type(exc).__name__}
print("SCOUTOPS_RESULT="+json.dumps(result),flush=True)
'''


def extract_result(output):
    lines = [line.removeprefix("SCOUTOPS_RESULT=") for line in output.splitlines() if line.startswith("SCOUTOPS_RESULT=")]
    if len(lines) != 1:
        raise RuntimeError("account_release_no_authoritative_response_check_state_before_retry")
    return json.loads(lines[0])


def transfer_exclusive(ssh, archive, destination, on_open=lambda: None):
    with ssh.open_sftp() as sftp:
        with archive.open("rb") as local, sftp.open(destination, "wxb") as remote:
            on_open()
            remote.chmod(0o600)
            shutil.copyfileobj(local, remote, length=1024 * 1024)
            remote.flush()


@contextlib.contextmanager
def project_ssh(deploy):
    with paramiko.SSHClient() as ssh:
        ssh.load_host_keys(str(pathlib.Path.home() / ".ssh" / "known_hosts"))
        ssh.set_missing_host_key_policy(paramiko.RejectPolicy())
        ssh.connect(deploy["HOST"], port=22, username=deploy["SSH_USER"],
                    password=deploy["read_windows_credential"](), allow_agent=False, look_for_keys=False, timeout=12)
        yield ssh


def probe_standalone_crawler(ssh, deploy, scripts):
    root = deploy["PROJECT_ROOT"]
    command = ("cd " + shlex.quote(root + "/backend") + " && " + shlex.quote(deploy["NODE_BIN"]) +
               " --env-file=" + shlex.quote(root + "/config/product_scout.env") + " --input-type=module -")
    source = (scripts / "lib/account-crawler-cutover-preflight.mjs").read_text(encoding="utf-8") + r'''
import mysql from 'mysql2/promise';
const e=process.env;
if(e.DB_HOST!=='127.0.0.1'||e.DB_NAME!=='product_scout'||e.DB_USER!=='product_scout')process.exit(2);
const db=await mysql.createConnection({host:e.DB_HOST,port:Number(e.DB_PORT),user:e.DB_USER,password:e.DB_PASSWORD,database:e.DB_NAME,connectTimeout:8000});
try {
 await db.query('START TRANSACTION READ ONLY');
 const [[target]]=await db.query('SELECT DATABASE() db,VERSION() version,CURRENT_USER() account');
 if(target.db!=='product_scout'||!target.version.startsWith('5.7.')||!/^product_scout@[^@]+$/.test(target.account))process.exitCode=2;
 else process.stdout.write(JSON.stringify(await readStandaloneCrawlerCutoverPreflight(db))+'\n');
}finally{await db.rollback();await db.end();}
'''
    stdin, stdout, _stderr = ssh.exec_command(command, timeout=20)
    stdin.write(source)
    stdin.channel.shutdown_write()
    reply = stdout.read().decode()
    if stdout.channel.recv_exit_status():
        raise RuntimeError("account_release_standalone_crawler_probe_failed")
    counts = json.loads(reply)
    if set(counts) != {"running", "leases"} or not all(type(x) is int and x >= 0 for x in counts.values()):
        raise RuntimeError("account_release_standalone_crawler_probe_invalid")
    return counts


def require_drained_crawler(counts):
    if counts["running"] or counts["leases"]:
        raise RuntimeError("account_cutover_standalone_crawler_not_drained:" + json.dumps(counts))


def verify_public_retired_pages():
    for path in ("/select-context", "/org-admin/members", "/platform-admin/organizations"):
        connection = HTTPSConnection("midouai.medouai.com", timeout=10)
        try:
            connection.request("GET", path, headers={"Accept": "text/html", "Cache-Control": "no-cache"})
            response = connection.getresponse()
            try:
                if response.status != 404:
                    raise RuntimeError("account_release_public_legacy_page_visible:" + path + ":" + str(response.status))
            finally:
                response.close()
        finally:
            connection.close()


def evidence_suffix_identity(repo, previous, plan, interrupted, interrupted_plan, records):
    import subprocess
    if (not re.fullmatch(r"[a-f0-9]{40}", interrupted or "") or interrupted == previous
            or not re.fullmatch(r"[a-f0-9]{64}", interrupted_plan or "") or interrupted_plan == plan
            or not re.fullmatch(r"[1-9][0-9]{0,19}", records or "")):
        raise RuntimeError("account_release_evidence_suffix_identity_invalid")
    names = subprocess.check_output(["git", "diff", "--name-only", interrupted, "HEAD", "--",
                                     "database/migrations"], cwd=repo, text=True).splitlines()
    expected = ["database/migrations/0190_evidence_account_scope." + direction + ".sql"
                for direction in ("down", "up")]
    # Never change an acknowledged receipt or any other pending script in this recovery.
    if names != expected or subprocess.run(
        ["git", "merge-base", "--is-ancestor", interrupted, "HEAD"], cwd=repo,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    ).returncode:
        raise RuntimeError("account_release_evidence_suffix_migration_drift")
    return dict(interrupted=interrupted, interrupted_plan=interrupted_plan, sealed_records=records)


def runtime_recovery_identity(repo, previous, plan, interrupted, interrupted_plan, records):
    import subprocess
    if (not re.fullmatch(r"[a-f0-9]{40}", previous or "") or
            not re.fullmatch(r"[a-f0-9]{40}", interrupted or "") or interrupted == previous or
            not re.fullmatch(r"[a-f0-9]{64}", interrupted_plan or "") or interrupted_plan == plan or
            not re.fullmatch(r"[1-9][0-9]{0,19}", records or "")):
        raise RuntimeError("account_release_runtime_recovery_identity_invalid")
    if (subprocess.run(["git", "merge-base", "--is-ancestor", previous, "HEAD"], cwd=repo,
                       capture_output=True).returncode or
            subprocess.check_output(["git", "diff", "--name-only", previous, "HEAD", "--",
                                     "database/migrations", "packages/database/src/account-release-receipts.ts"],
                                    cwd=repo).strip()):
        raise RuntimeError("account_release_runtime_recovery_migration_drift")
    return dict(interrupted=interrupted, interrupted_plan=interrupted_plan, sealed_records=records,
                runtime_recovery=True)


def execute(repo, previous, plan, suffix=None):
    if not re.fullmatch(r"[a-f0-9]{40}", previous) or not re.fullmatch(r"[a-f0-9]{64}", plan):
        raise RuntimeError("account_release_expected_sha_required")
    scripts = repo / "scripts"
    package = runpy.run_path(str(scripts / SOURCES["package"]))
    deploy = runpy.run_path(str(scripts / "deploy-baota.py"))
    with tempfile.TemporaryDirectory(prefix="scoutops-authorized-release-") as temporary:
        archive = pathlib.Path(temporary) / "runtime.tar.gz"
        artifact = package["build_account_archive"](repo, plan, archive)
        build = artifact["build_sha"]
        if build == previous:
            raise RuntimeError("account_release_same_build_not_cutover")
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        with project_ssh(deploy) as ssh:
            actual = deploy["remote_python"](ssh, deploy["production_identity_source"](), timeout=20)
            migration = package["MIGRATION"] if (suffix or {}).get("runtime_recovery") else ACCOUNT_RELEASE_BASELINE_MIGRATION
            if actual["build_sha"] != previous or actual["migration_version"] != migration:
                raise RuntimeError("account_release_live_baseline_changed")
            deploy["verify_production_sha_history"](repo, previous, build)
            require_drained_crawler(probe_standalone_crawler(ssh, deploy, scripts))
            destination = deploy["PROJECT_ROOT"] + "/config/account-upload-" + build + ".tar.gz"
            transfer_exclusive(ssh, archive, destination)
            source = remote_source(scripts, dict(build=build, previous=previous, plan=plan, archive_sha=digest,
                                                  **(suffix or {})))
            stdin, stdout, stderr = ssh.exec_command(deploy["PANEL_PYTHON"] + " -B -", timeout=None)
            stdin.write(source)
            stdin.channel.shutdown_write()
            result = extract_result(stdout.read().decode())
            if stdout.channel.recv_exit_status() or not result["status"]:
                raise RuntimeError("account_release_formal_failure:" + json.dumps(result))
        health = deploy["verify_public"](build)
        verify_public_retired_pages()
        health["retiredPages"] = True
        return dict(result, health=health)


TASK_CLEANUP_FILE_PROBE = r'''
import hashlib,json,os,pathlib
root=pathlib.Path('/www/wwwroot/ai选品');backend=root/'backend'
for p in (root,root/'config',backend):
    if p.is_symlink() or p.resolve(strict=True)!=p or not p.is_dir():raise RuntimeError('task_cleanup_file_probe_path_invalid')
files={}
def failed(_):raise RuntimeError('task_cleanup_file_probe_unreadable')
for base,dirs,names in os.walk(backend,followlinks=False,onerror=failed):
    base=pathlib.Path(base)
    if base==backend and 'node_modules' in dirs:dirs.remove('node_modules')
    for name in dirs:
        p=base/name
        if p.is_symlink() or p.resolve(strict=True)!=p:raise RuntimeError('task_cleanup_file_probe_link_invalid')
    for name in names:
        p=base/name
        if p.is_symlink() or not p.is_file() or p.stat().st_nlink!=1:raise RuntimeError('task_cleanup_file_probe_file_invalid')
        h=hashlib.sha256()
        with p.open('rb') as f:
            for data in iter(lambda:f.read(1048576),b''):h.update(data)
        files[p.relative_to(backend).as_posix()]=h.hexdigest()
release=root/'config/release.env'
if release.is_symlink() or not release.is_file():raise RuntimeError('task_cleanup_file_probe_release_invalid')
print('SCOUTOPS_RESULT='+json.dumps({'status':True,'backend_files':files,'release_sha256':hashlib.sha256(release.read_bytes()).hexdigest()}))
'''


TASK_CLEANUP_TRIGGER_PREFLIGHT = r'''
import mysql from 'mysql2/promise';
const e=process.env;
if(e.DB_HOST!=='127.0.0.1'||e.DB_NAME!=='product_scout'||e.DB_USER!=='product_scout')throw Error('task_cleanup_trigger_target_invalid');
const db=await mysql.createConnection({host:e.DB_HOST,port:Number(e.DB_PORT||3306),user:e.DB_USER,password:e.DB_PASSWORD,database:e.DB_NAME,connectTimeout:5000});
try {
 const [[identity]]=await db.query('SELECT DATABASE() db,VERSION() version,CURRENT_USER() account,@@global.log_bin log_bin,@@global.log_bin_trust_function_creators trust_creators');
 if(identity.db!=='product_scout'||!/^5\.7\./.test(identity.version)||!/^product_scout@[^@]+$/.test(identity.account))throw Error('task_cleanup_trigger_target_invalid');
 const [grants]=await db.query('SHOW GRANTS FOR CURRENT_USER');let globalSuper=false;
 for(const row of grants)for(const value of Object.values(row)) {
  const match=/^GRANT (.+?) ON \*\.\* TO /i.exec(String(value));
  if(match){const names=match[1].split(',').map(x=>x.trim().toUpperCase());if(names.includes('SUPER')||names.includes('ALL PRIVILEGES'))globalSuper=true;}
 }
 const logBin=Number(identity.log_bin),trust=Number(identity.trust_creators);
 if(![0,1].includes(logBin)||![0,1].includes(trust))throw Error('task_cleanup_trigger_variables_invalid');
 console.log(JSON.stringify({identity:{db:identity.db,version:identity.version,account:identity.account},log_bin:logBin,trust_creators:trust,global_super:globalSuper,allowed:logBin===0||trust===1||globalSuper}));
} finally {await db.end();}
'''


def verify_task_cleanup_trigger_capability(ssh, deploy):
    # Read only, before upload/pause/stop. Database-level ALL is not global SUPER.
    command = ("cd " + shlex.quote(deploy["PROJECT_ROOT"] + "/backend") + " && " +
               shlex.quote(deploy["NODE_BIN"]) + " --env-file=" +
               shlex.quote(deploy["PROJECT_ROOT"] + "/config/product_scout.env") + " --input-type=module -")
    stdin, stdout, stderr = ssh.exec_command(command, timeout=20)
    stdin.write(TASK_CLEANUP_TRIGGER_PREFLIGHT)
    stdin.channel.shutdown_write()
    raw, error = stdout.read(), stderr.read()
    if stdout.channel.recv_exit_status():
        raise RuntimeError("task_cleanup_trigger_preflight_failed:" + hashlib.sha256(error).hexdigest())
    try:
        result = json.loads(raw)
    except (ValueError, TypeError):
        raise RuntimeError("task_cleanup_trigger_preflight_unverified") from None
    if (not isinstance(result, dict) or set(result) != {"identity", "log_bin", "trust_creators", "global_super", "allowed"} or
            type(result["log_bin"]) is not int or result["log_bin"] not in (0, 1) or
            type(result["trust_creators"]) is not int or result["trust_creators"] not in (0, 1) or
            type(result["global_super"]) is not bool or type(result["allowed"]) is not bool or
            result["allowed"] != (result["log_bin"] == 0 or result["trust_creators"] == 1 or result["global_super"]) or
            not isinstance(result["identity"], dict) or result["identity"].get("db") != "product_scout" or
            not str(result["identity"].get("version", "")).startswith("5.7.") or
            not re.fullmatch(r"product_scout@[^@]+", result["identity"].get("account", ""))):
        raise RuntimeError("task_cleanup_trigger_preflight_unverified")
    if not result["allowed"]:
        raise RuntimeError("task_cleanup_trigger_creation_requires_DBA_review")
    return result


def verify_task_cleanup_dba_capability(ssh, deploy, repo, build, rebase_sha, dba_sha):
    if (deploy["PROJECT_ROOT"] != "/www/wwwroot/ai选品" or
            not re.fullmatch(r"[a-f0-9]{40}", build or "") or
            any(not re.fullmatch(r"[a-f0-9]{64}", value or "") for value in (rebase_sha, dba_sha))):
        raise RuntimeError("task_cleanup_dba_action_binding_required")
    def data(source):
        return "data:text/javascript;base64," + base64.b64encode(source.encode()).decode()
    lib = repo / "scripts/lib"
    identity = data((lib / "task-dba-identity.mjs").read_text(encoding="utf-8"))
    connector = data((lib / "task-dba-credential-connector.mjs").read_text(encoding="utf-8").replace(
        'from "./task-dba-identity.mjs"', "from " + json.dumps(identity)))
    preflight = data((lib / "task-dba-capability-preflight.mjs").read_text(encoding="utf-8").replace(
        'from "./task-dba-credential-connector.mjs"', "from " + json.dumps(connector)))
    source = ("import mysql from 'mysql2/promise';import {verifyTaskDbaCapability} from " + json.dumps(preflight) +
        ";try {console.log(JSON.stringify(await verifyTaskDbaCapability(" +
        json.dumps(dict(buildSha=build, coreApprovalSha256=rebase_sha, dbaApprovalSha256=dba_sha)) +
        ",{connect:options=>mysql.createConnection(options)})));}catch {console.error('task_cleanup_dba_capability_unverified');process.exitCode=1;}")
    command = ("cd " + shlex.quote(deploy["PROJECT_ROOT"] + "/backend") + " && " +
               shlex.quote(deploy["NODE_BIN"]) + " --input-type=module -")
    stdin, stdout, stderr = ssh.exec_command(command, timeout=30)
    stdin.write(source)
    stdin.channel.shutdown_write()
    raw, error = stdout.read(), stderr.read()
    if stdout.channel.recv_exit_status():
        raise RuntimeError("task_cleanup_dba_capability_failed:" + hashlib.sha256(error).hexdigest())
    try:
        result = json.loads(raw)
    except (ValueError, TypeError):
        raise RuntimeError("task_cleanup_dba_capability_unverified") from None
    if (not isinstance(result, dict) or
            set(result) != {"status", "account", "server_uuid", "build_sha", "dba_approval_sha256",
                           "log_bin", "trust_creators", "binlog_format", "privileges_verified", "connection_closed"} or
            result["status"] != "dba_capability_verified" or result["build_sha"] != build or
            result["dba_approval_sha256"] != dba_sha or
            not re.fullmatch(r"scoutops_dba_\d{8}_[a-f0-9]{8}@127\.0\.0\.1", result["account"] or "") or
            not re.fullmatch(r"[a-f0-9-]{36}", result["server_uuid"] or "") or
            type(result["log_bin"]) is not int or result["log_bin"] != 1 or
            type(result["trust_creators"]) is not int or result["trust_creators"] != 0 or
            result["binlog_format"] != "ROW" or result["privileges_verified"] is not True or
            result["connection_closed"] is not True):
        raise RuntimeError("task_cleanup_dba_capability_unverified")
    return result


def assert_task_cleanup_module_delta(operation, manifest, observed):
    target = {name[len("backend/"):]: sha for name, sha in manifest["files"].items() if name.startswith("backend/")}
    actual = observed.get("backend_files")
    if (not isinstance(actual, dict) or observed.get("release_sha256") != operation["release_before_sha256"] or
            any(name not in target for name in actual)):
        raise RuntimeError("task_cleanup_live_inventory_or_release_changed")
    delta = {name: {"before": actual.get(name), "after": sha}
             for name, sha in target.items() if actual.get(name) != sha}
    if delta != operation["changes"]:
        raise RuntimeError("task_cleanup_exact_module_delta_required")


def verify_task_cleanup_schema_binding(repo, node, operation):
    import subprocess
    # Preserve nested field order: this is the existing compiler's pinned digest,
    # not a newly normalized/re-signed schema or an authorization decision.
    source = "import fs from 'node:fs';import {buildTaskProvenancePlan} from './scripts/lib/collection-task-provenance-plan.mjs';process.stdout.write(buildTaskProvenancePlan(JSON.parse(fs.readFileSync(0,'utf8'))).schema_sha256);"
    result = subprocess.run([str(node), "--input-type=module", "-e", source], cwd=repo,
        input=json.dumps(operation["pristine_schema"], ensure_ascii=False, separators=(",", ":")),
        capture_output=True, text=True, encoding="utf-8", timeout=30)
    if result.returncode or result.stdout.strip() != operation["schema_sha256"]:
        raise RuntimeError("task_cleanup_operation_schema_binding_invalid")


@contextlib.contextmanager
def project_dba_maintenance(ssh, deploy, repo, build, dba_sha, maintenance_sha):
    if (deploy["PROJECT_ROOT"] != "/www/wwwroot/ai选品" or
            not re.fullmatch(r"[a-f0-9]{40}", build or "") or
            any(not re.fullmatch(r"[a-f0-9]{64}", value or "") for value in (dba_sha, maintenance_sha))):
        raise RuntimeError("task_cleanup_dba_maintenance_explicit_approval_required")
    binding = dict(buildSha=build, dbaApprovalSha256=dba_sha, maintenanceApprovalSha256=maintenance_sha)
    # Root-capable helper must come from the packaged immutable commit, never a dirty file.
    source = subprocess.check_output(['git', 'show', build + ':scripts/baota-task-dba-maintenance.py'],
                                     cwd=repo).decode('utf-8')
    source += "\nmaintenance_main(" + repr(binding) + ")\n"
    encoded = base64.b64encode(source.encode()).decode()
    command = (shlex.quote(deploy["PANEL_PYTHON"]) + " -u -B -c " + shlex.quote(
        "import base64;exec(compile(base64.b64decode(" + repr(encoded) + "),'project_dba_maintenance','exec'))"))
    stdin, stdout, stderr = ssh.exec_command(command, timeout=60)
    def receive():
        line = stdout.readline(65537)
        if isinstance(line, bytes): line = line.decode('utf-8')
        if len(line) > 65536 or not line.startswith('SCOUTOPS_DBA_MAINTENANCE='):
            raise RuntimeError("task_cleanup_dba_maintenance_receipt_missing")
        try: return json.loads(line.split('=', 1)[1])
        except (ValueError, TypeError):
            raise RuntimeError("task_cleanup_dba_maintenance_receipt_invalid") from None
    first = None
    active = False
    try:
        first = receive()
        if first != dict(status='active_verified', build_sha=build):
            raise RuntimeError("task_cleanup_dba_maintenance_activation_unverified")
        active = True
        yield first
    finally:
        # Never terminate/kill a helper that may still own elevated privileges.
        # EOF, explicit close, expiry and revocation all enter its cleanup finally.
        if active:
            try:
                stdin.write('{"action":"close"}\n')
                stdin.flush()
            except (OSError, EOFError, paramiko.SSHException):
                pass  # Expiry may already have produced a final receipt; read it, never replay SQL.
        try: stdin.channel.shutdown_write()
        except (OSError, EOFError, paramiko.SSHException): pass
        if active:
            final = receive()
            if final.get('status') != 'locked_usage_verified' or final.get('account_safe') is not True:
                raise RuntimeError("task_cleanup_dba_maintenance_cleanup_unverified")
            deadline = time.monotonic() + 60
            while not stdout.channel.exit_status_ready():
                if time.monotonic() >= deadline:
                    raise RuntimeError("task_cleanup_dba_maintenance_helper_exit_unverified")
                time.sleep(0.1)
            if stdout.channel.recv_exit_status() != 0:
                raise RuntimeError("task_cleanup_dba_maintenance_cleanup_unverified")
            first['cleanup'] = final


@contextlib.contextmanager
def reserved_dba_coordinator(ssh, deploy, repo, args, templates):
    # Read trusted source from the exact immutable packaged commit, never template text.
    def source(name):
        return subprocess.check_output(['git', 'show', args['build'] + ':scripts/' + name], cwd=repo).decode('utf-8')
    contents = {key: source(name) for key, name in SOURCES.items()}
    code = source('baota-task-dba-reserved.py') + '\nrun_reserved(' + repr(args) + ',' + repr(contents) + ',' + repr(templates) + ')\n'
    packed = base64.b64encode(zlib.compress(code.encode())).decode()
    if len(packed) > 4 * 1024 * 1024:
        raise RuntimeError('task_cleanup_dba_reserved_source_too_large')
    bootstrap = "import sys,base64,zlib;exec(compile(zlib.decompress(base64.b64decode(sys.stdin.readline(4194305))),'reserved_dba_coordinator','exec'))"
    command = shlex.quote(deploy['PANEL_PYTHON']) + ' -u -B -c ' + shlex.quote(bootstrap)
    stdin, stdout, stderr = ssh.exec_command(command, timeout=None)
    stdin.write(packed + '\n'); stdin.flush()
    def line_value(prefix):
        line = stdout.readline(65537)
        if isinstance(line, bytes): line = line.decode('utf-8')
        if len(line) > 65536 or not line.startswith(prefix):
            raise RuntimeError('task_cleanup_dba_reserved_receipt_missing')
        try: return json.loads(line[len(prefix):])
        except (ValueError, TypeError):
            raise RuntimeError('task_cleanup_dba_reserved_receipt_invalid') from None
    try:
        ready = line_value('SCOUTOPS_DBA_RESERVED=')
    except Exception:
        stdin.channel.shutdown_write()
        raise
    if (not isinstance(ready, dict) or ready.get('status') != 'dba_receipts_reserved' or ready.get('build_sha') != args['build'] or
            type(ready.get('coordinator_pid')) is not int or ready['coordinator_pid'] <= 0 or
            ready.get('cleanup_approval_sha256') != args['approval_sha'] or
            any(not isinstance(ready.get(k), str) or not re.fullmatch(r'[a-f0-9]{64}', ready[k]) for k in
                ('rebase_approval_sha256', 'dba_approval_sha256', 'maintenance_approval_sha256'))):
        stdin.channel.shutdown_write()
        raise RuntimeError('task_cleanup_dba_reserved_binding_changed')
    executed = False
    class Session:
        receipts = ready
        def execute(self):
            nonlocal executed
            if executed: raise RuntimeError('task_cleanup_dba_reserved_no_replay')
            executed = True
            stdin.write('{"action":"execute"}\n'); stdin.flush(); stdin.channel.shutdown_write()
        def result(self):
            if not executed: raise RuntimeError('task_cleanup_dba_reserved_execute_required')
            while True:
                line = stdout.readline(65537)
                if isinstance(line, bytes): line = line.decode('utf-8')
                if len(line) > 65536 or not line:
                    raise RuntimeError('task_cleanup_dba_reserved_result_missing')
                if line.startswith('SCOUTOPS_DBA_HEARTBEAT='):
                    value = json.loads(line.split('=', 1)[1])
                    if value.get('coordinator_pid') != ready['coordinator_pid']:
                        raise RuntimeError('task_cleanup_dba_reserved_pid_changed')
                    print(json.dumps(dict(event='reserved_coordinator_heartbeat', **value)), flush=True)
                elif line.startswith('SCOUTOPS_RESULT='):
                    value = json.loads(line.split('=', 1)[1])
                    if stdout.channel.recv_exit_status() or value.get('status') is not True:
                        raise RuntimeError('task_cleanup_dba_reserved_formal_failure:' + json.dumps(value))
                    return value
                else: raise RuntimeError('task_cleanup_dba_reserved_unrecognized_output')
    try: yield Session()
    finally:
        if not executed:
            stdin.channel.shutdown_write()  # EOF aborts reservation; no upload/pause/mutation.


@contextlib.contextmanager
def reserved_completed_coordinator(ssh, deploy, repo, args, templates):
    # Read trusted source from the exact immutable packaged commit, never template text.
    def source(name):
        return subprocess.check_output(['git', 'show', args['build'] + ':scripts/' + name], cwd=repo).decode('utf-8')
    contents = {key: source(name) for key, name in SOURCES.items()}
    common = source('baota-task-dba-reserved.py')
    management = source('baota-task-dba-maintenance.py')
    code = "common={'__name__':'completed_receipt_helpers'};maintenance={'__name__':'account_readonly'}\n" + \
        'exec(compile(' + repr(common) + ',"immutable_helpers","exec"),common)\n' + \
        'exec(compile(' + repr(management) + ',"immutable_account_reader","exec"),maintenance)\n' + \
        source('baota-task-completed-reserved.py') + '\nrun_reserved(' + repr(args) + ',' + repr(contents) + ',' + repr(templates) + ',common,maintenance)\n'
    packed = base64.b64encode(zlib.compress(code.encode())).decode()
    if len(packed) > 4 * 1024 * 1024:
        raise RuntimeError('task_cleanup_completed_reserved_source_too_large')
    bootstrap = "import sys,base64,zlib;exec(compile(zlib.decompress(base64.b64decode(sys.stdin.readline(4194305))),'reserved_completed_coordinator','exec'))"
    command = shlex.quote(deploy['PANEL_PYTHON']) + ' -u -B -c ' + shlex.quote(bootstrap)
    stdin, stdout, stderr = ssh.exec_command(command, timeout=None)
    stdin.write(packed + '\n'); stdin.flush()
    def line_value(prefix):
        line = stdout.readline(65537)
        if isinstance(line, bytes): line = line.decode('utf-8')
        if len(line) > 65536 or not line.startswith(prefix):
            raise RuntimeError('task_cleanup_completed_reserved_receipt_missing')
        try: return json.loads(line[len(prefix):])
        except (ValueError, TypeError):
            raise RuntimeError('task_cleanup_completed_reserved_receipt_invalid') from None
    try:
        ready = line_value('SCOUTOPS_COMPLETED_RESERVED=')
    except Exception:
        stdin.channel.shutdown_write()
        raise
    if (not isinstance(ready, dict) or ready.get('status') != 'completed_receipts_reserved' or ready.get('build_sha') != args['build'] or
            type(ready.get('coordinator_pid')) is not int or ready['coordinator_pid'] <= 0 or
            ready.get('cleanup_approval_sha256') != args['approval_sha'] or
            any(not isinstance(ready.get(k), str) or not re.fullmatch(r'[a-f0-9]{64}', ready[k]) for k in
                ('post_approval_sha256',))):
        stdin.channel.shutdown_write()
        raise RuntimeError('task_cleanup_completed_reserved_binding_changed')
    executed = False
    class Session:
        receipts = ready
        def execute(self):
            nonlocal executed
            if executed: raise RuntimeError('task_cleanup_completed_reserved_no_replay')
            executed = True
            stdin.write('{"action":"execute"}\n'); stdin.flush(); stdin.channel.shutdown_write()
        def result(self):
            if not executed: raise RuntimeError('task_cleanup_completed_reserved_execute_required')
            while True:
                line = stdout.readline(65537)
                if isinstance(line, bytes): line = line.decode('utf-8')
                if len(line) > 65536 or not line:
                    raise RuntimeError('task_cleanup_completed_reserved_result_missing')
                if line.startswith('SCOUTOPS_COMPLETED_HEARTBEAT='):
                    value = json.loads(line.split('=', 1)[1])
                    if value.get('coordinator_pid') != ready['coordinator_pid']:
                        raise RuntimeError('task_cleanup_completed_reserved_pid_changed')
                    print(json.dumps(dict(event='reserved_coordinator_heartbeat', **value)), flush=True)
                elif line.startswith('SCOUTOPS_RESULT='):
                    value = json.loads(line.split('=', 1)[1])
                    if stdout.channel.recv_exit_status() or value.get('status') is not True:
                        raise RuntimeError('task_cleanup_completed_reserved_formal_failure:' + json.dumps(value))
                    return value
                else: raise RuntimeError('task_cleanup_completed_reserved_unrecognized_output')
    try: yield Session()
    finally:
        if not executed:
            stdin.channel.shutdown_write()  # EOF aborts reservation; no upload/pause/mutation.


@contextlib.contextmanager
def reserved_purged_runtime_coordinator(ssh, deploy, repo, args, templates):
    # Read trusted source from the exact immutable packaged commit, never template text.
    def source(name):
        return subprocess.check_output(['git', 'show', args['build'] + ':scripts/' + name], cwd=repo).decode('utf-8')
    contents = {key: source(name) for key, name in SOURCES.items()}
    common = source('baota-task-dba-reserved.py')
    management = source('baota-task-dba-maintenance.py')
    code = "common={'__name__':'completed_receipt_helpers'};maintenance={'__name__':'account_readonly'}\n" + \
        'exec(compile(' + repr(common) + ',"immutable_helpers","exec"),common)\n' + \
        'exec(compile(' + repr(management) + ',"immutable_account_reader","exec"),maintenance)\n' + \
        source('baota-task-purged-runtime-reserved.py') + '\nrun_reserved(' + repr(args) + ',' + repr(contents) + ',' + repr(templates) + ',common,maintenance)\n'
    packed = base64.b64encode(zlib.compress(code.encode())).decode()
    if len(packed) > 4 * 1024 * 1024:
        raise RuntimeError('task_cleanup_purged_runtime_reserved_source_too_large')
    bootstrap = "import sys,base64,zlib;exec(compile(zlib.decompress(base64.b64decode(sys.stdin.readline(4194305))),'reserved_purged_runtime_coordinator','exec'))"
    command = shlex.quote(deploy['PANEL_PYTHON']) + ' -u -B -c ' + shlex.quote(bootstrap)
    stdin, stdout, stderr = ssh.exec_command(command, timeout=None)
    stdin.write(packed + '\n'); stdin.flush()
    def line_value(prefix):
        line = stdout.readline(65537)
        if isinstance(line, bytes): line = line.decode('utf-8')
        if len(line) > 65536 or not line.startswith(prefix):
            raise RuntimeError('task_cleanup_purged_runtime_reserved_receipt_missing')
        try: return json.loads(line[len(prefix):])
        except (ValueError, TypeError):
            raise RuntimeError('task_cleanup_purged_runtime_reserved_receipt_invalid') from None
    try:
        ready = line_value('SCOUTOPS_PURGED_RUNTIME_RESERVED=')
    except Exception:
        stdin.channel.shutdown_write()
        raise
    if (not isinstance(ready, dict) or ready.get('status') != 'purged_runtime_receipts_reserved' or ready.get('build_sha') != args['build'] or
            type(ready.get('coordinator_pid')) is not int or ready['coordinator_pid'] <= 0 or
            ready.get('cleanup_approval_sha256') != args['approval_sha'] or
            any(not isinstance(ready.get(k), str) or not re.fullmatch(r'[a-f0-9]{64}', ready[k]) for k in
                ('runtime_approval_sha256',))):
        stdin.channel.shutdown_write()
        raise RuntimeError('task_cleanup_purged_runtime_reserved_binding_changed')
    executed = False
    class Session:
        receipts = ready
        def execute(self):
            nonlocal executed
            if executed: raise RuntimeError('task_cleanup_purged_runtime_reserved_no_replay')
            executed = True
            stdin.write('{"action":"execute"}\n'); stdin.flush(); stdin.channel.shutdown_write()
        def result(self):
            if not executed: raise RuntimeError('task_cleanup_purged_runtime_reserved_execute_required')
            while True:
                line = stdout.readline(65537)
                if isinstance(line, bytes): line = line.decode('utf-8')
                if len(line) > 65536 or not line:
                    raise RuntimeError('task_cleanup_purged_runtime_reserved_result_missing')
                if line.startswith('SCOUTOPS_PURGED_RUNTIME_HEARTBEAT='):
                    value = json.loads(line.split('=', 1)[1])
                    if value.get('coordinator_pid') != ready['coordinator_pid']:
                        raise RuntimeError('task_cleanup_purged_runtime_reserved_pid_changed')
                    print(json.dumps(dict(event='reserved_coordinator_heartbeat', **value)), flush=True)
                elif line.startswith('SCOUTOPS_RESULT='):
                    value = json.loads(line.split('=', 1)[1])
                    if stdout.channel.recv_exit_status() or value.get('status') is not True:
                        raise RuntimeError('task_cleanup_purged_runtime_reserved_formal_failure:' + json.dumps(value))
                    return value
                else: raise RuntimeError('task_cleanup_purged_runtime_reserved_unrecognized_output')
    try: yield Session()
    finally:
        if not executed:
            stdin.channel.shutdown_write()  # EOF aborts reservation; no upload/pause/mutation.


def execute_task_cleanup(repo, previous, plan, operation_path, operation_sha, approval_sha, *, rebase=False, rebase_approval_sha=None, dba_rebase=False, dba_approval_sha=None, dba_maintenance_sha=None, receipt_templates_path=None, receipt_templates_sha=None):
    # Explicit entry only. Operation JSON supplies parameters, never an action,
    # host, executable path, authorization policy or service selector.
    if (not re.fullmatch(r"[a-f0-9]{40}", previous or "") or
            any(not re.fullmatch(r"[a-f0-9]{64}", x or "") for x in (plan, operation_sha, approval_sha))):
        raise RuntimeError("task_cleanup_expected_sha_required")
    reserved = dba_rebase and receipt_templates_path is not None
    if rebase and not reserved and not re.fullmatch(r"[a-f0-9]{64}", rebase_approval_sha or ""):
        raise RuntimeError("task_cleanup_rebase_approval_required")
    if not rebase and rebase_approval_sha is not None:
        raise RuntimeError("task_cleanup_rebase_action_required")
    if reserved:
        if not rebase or not re.fullmatch(r'[a-f0-9]{64}', receipt_templates_sha or '') or any(
                v is not None for v in (rebase_approval_sha, dba_approval_sha, dba_maintenance_sha)):
            raise RuntimeError('task_cleanup_dba_reserved_explicit_template_required')
    elif dba_rebase:
        if not rebase or not re.fullmatch(r"[a-f0-9]{64}", dba_approval_sha or ""):
            raise RuntimeError("task_cleanup_dba_action_binding_required")
        if not re.fullmatch(r"[a-f0-9]{64}", dba_maintenance_sha or ""):
            raise RuntimeError("task_cleanup_dba_maintenance_explicit_approval_required")
    elif dba_approval_sha is not None or dba_maintenance_sha is not None:
        raise RuntimeError("task_cleanup_dba_action_required")
    if not reserved and (receipt_templates_path is not None or receipt_templates_sha is not None):
        raise RuntimeError('task_cleanup_dba_reserved_action_required')
    raw = pathlib.Path(operation_path).read_bytes()
    if len(raw) > 1024 * 1024 or hashlib.sha256(raw).hexdigest() != operation_sha:
        raise RuntimeError("task_cleanup_operation_file_changed")
    operation = json.loads(raw)
    scripts = repo / "scripts"
    package = runpy.run_path(str(scripts / SOURCES["package"]))
    coordinator = runpy.run_path(str(scripts / SOURCES["coordinator"]))
    operation = coordinator["validate_task_cleanup_operation"](
        operation, operation.get("build_sha") if isinstance(operation, dict) else None, allow_rebase=rebase)
    deploy = runpy.run_path(str(scripts / "deploy-baota.py"))
    if (deploy["HOST"] != "192.168.1.220" or deploy["PROJECT_ROOT"] != "/www/wwwroot/ai选品" or
            deploy["CREDENTIAL_TARGET"] != "ssh@192.168.1.220:22/root"):
        raise RuntimeError("task_cleanup_fixed_host_required")
    verify_task_cleanup_schema_binding(repo, deploy["local_node_executable"](), operation)
    with tempfile.TemporaryDirectory(prefix="scoutops-node-cleanup-package-") as temporary:
        archive = pathlib.Path(temporary) / "node-runtime.tar.gz"
        artifact = package["build_node_only_archive"](repo, plan, archive)
        build = artifact["build_sha"]
        if build == previous or artifact.get("runtime_scope") != "node_only":
            raise RuntimeError("task_cleanup_node_package_identity_invalid")
        operation = coordinator["validate_task_cleanup_operation"](operation, build, allow_rebase=rebase)
        import tarfile
        with tarfile.open(archive, "r:gz") as packaged:
            packaged_manifest_bytes = packaged.extractfile("manifest.json").read()
            manifest = json.loads(packaged_manifest_bytes)
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        templates = None
        if reserved:
            raw_templates = pathlib.Path(receipt_templates_path).read_bytes()
            if len(raw_templates) > 16 * 1024 * 1024 or hashlib.sha256(raw_templates).hexdigest() != receipt_templates_sha:
                raise RuntimeError('task_cleanup_dba_reserved_template_changed')
            template_module = runpy.run_path(str(scripts / 'baota-task-dba-reserved.py'))
            manifest_sha = hashlib.sha256(packaged_manifest_bytes).hexdigest()
            templates = template_module['validate_templates'](json.loads(raw_templates), build, manifest_sha)
        with project_ssh(deploy) as ssh:
            actual = deploy["remote_python"](ssh, deploy["production_identity_source"](), timeout=20)
            if actual["build_sha"] != previous or actual["migration_version"] != package["MIGRATION"]:
                raise RuntimeError("task_cleanup_live_baseline_changed")
            deploy["verify_production_sha_history"](repo, previous, build)
            observed = deploy["remote_python"](ssh, TASK_CLEANUP_FILE_PROBE, timeout=60)
            assert_task_cleanup_module_delta(operation, manifest, observed)
            if reserved:
                args = dict(task_cleanup=True, task_cleanup_rebase=True, task_cleanup_dba_rebase=True,
                    build=build, previous=previous, plan=plan, archive_sha=digest, operation=operation, approval_sha=approval_sha)
                with reserved_dba_coordinator(ssh, deploy, repo, args, templates) as session:
                    r = session.receipts
                    with project_dba_maintenance(ssh, deploy, repo, build, r['dba_approval_sha256'], r['maintenance_approval_sha256']) as maintained:
                        verify_task_cleanup_dba_capability(ssh, deploy, repo, build, r['rebase_approval_sha256'], r['dba_approval_sha256'])
                        deploy['verify_public'](previous)
                        transfer_exclusive(ssh, archive, deploy['PROJECT_ROOT'] + '/config/account-upload-' + build + '.tar.gz')
                        session.execute()
                        result = session.result()
                    result['dba_maintenance'] = maintained['cleanup']
                return dict(result, health=deploy['verify_public'](build))
            maintenance = (project_dba_maintenance(ssh, deploy, repo, build, dba_approval_sha, dba_maintenance_sha)
                           if dba_rebase else contextlib.nullcontext({}))
            with maintenance as account_maintenance:
                if dba_rebase:
                    verify_task_cleanup_dba_capability(ssh, deploy, repo, build, rebase_approval_sha, dba_approval_sha)
                else:
                    verify_task_cleanup_trigger_capability(ssh, deploy)
                # A known runtime dependency failure must not be discovered only
                # after irreversible migration/purge. Reuse the original strict
                # public gate before uploading or pausing; no degraded exemption.
                deploy["verify_public"](previous)
                destination = deploy["PROJECT_ROOT"] + "/config/account-upload-" + build + ".tar.gz"
                transfer_exclusive(ssh, archive, destination)
                source = remote_source(scripts, dict(task_cleanup=True, build=build, previous=previous, plan=plan,
                    archive_sha=digest, operation=operation, approval_sha=approval_sha, task_cleanup_rebase=rebase, rebase_approval_sha=rebase_approval_sha,
                    task_cleanup_dba_rebase=dba_rebase, dba_approval_sha=dba_approval_sha))
                stdin, stdout, stderr = ssh.exec_command(deploy["PANEL_PYTHON"] + " -B -", timeout=None)
                stdin.write(source); stdin.channel.shutdown_write()
                result = extract_result(stdout.read().decode())
                if stdout.channel.recv_exit_status() or not result.get("status"):
                    raise RuntimeError("task_cleanup_formal_failure:" + json.dumps(result))
            if dba_rebase:
                result["dba_maintenance"] = account_maintenance["cleanup"]
        return dict(result, health=deploy["verify_public"](build))


def execute_completed_task_cleanup(repo, previous, plan, operation_path, operation_sha, approval_sha, template_path, template_sha):
    """Only the literal completed-postcheck CLI selects this no-DDL/no-grant path."""
    if (not re.fullmatch(r"[a-f0-9]{40}", previous or "") or
            any(not re.fullmatch(r"[a-f0-9]{64}", v or "") for v in (plan,operation_sha,approval_sha,template_sha))):
        raise RuntimeError("task_cleanup_completed_sha_required")
    raw=pathlib.Path(operation_path).read_bytes();raw_templates=pathlib.Path(template_path).read_bytes()
    if len(raw)>1024*1024 or hashlib.sha256(raw).hexdigest()!=operation_sha or len(raw_templates)>16*1024*1024 or hashlib.sha256(raw_templates).hexdigest()!=template_sha:
        raise RuntimeError("task_cleanup_completed_inputs_changed")
    scripts=repo/"scripts"
    coordinator=runpy.run_path(str(scripts/SOURCES["coordinator"]))
    operation=json.loads(raw)
    operation=coordinator["validate_task_cleanup_operation"](operation,operation.get("build_sha"))
    deploy=runpy.run_path(str(scripts/"deploy-baota.py"))
    if (deploy["HOST"]!="192.168.1.220" or deploy["PROJECT_ROOT"]!="/www/wwwroot/ai选品" or deploy["CREDENTIAL_TARGET"]!="ssh@192.168.1.220:22/root"):
        raise RuntimeError("task_cleanup_fixed_host_required")
    verify_task_cleanup_schema_binding(repo,deploy["local_node_executable"](),operation)
    package=runpy.run_path(str(scripts/SOURCES["package"]))
    with tempfile.TemporaryDirectory(prefix="scoutops-completed-package-") as temporary:
        archive=pathlib.Path(temporary)/"node-runtime.tar.gz"
        artifact=package["build_node_only_archive"](repo,plan,archive);build=artifact["build_sha"]
        operation=coordinator["validate_task_cleanup_operation"](operation,build)
        if build==previous or artifact.get("runtime_scope")!="node_only":raise RuntimeError("task_cleanup_completed_package_invalid")
        import tarfile
        with tarfile.open(archive,"r:gz") as packaged:manifest=json.loads(packaged.extractfile("manifest.json").read())
        with tarfile.open(archive,"r:gz") as packaged:manifest_sha=hashlib.sha256(packaged.extractfile("manifest.json").read()).hexdigest()
        templates=runpy.run_path(str(scripts/"baota-task-completed-reserved.py"))["validate_templates"](json.loads(raw_templates),build,manifest_sha)
        digest=hashlib.sha256(archive.read_bytes()).hexdigest()
        with project_ssh(deploy) as ssh:
            actual=deploy["remote_python"](ssh,deploy["production_identity_source"](),timeout=20)
            if actual["build_sha"]!=previous or actual["migration_version"]!=package["MIGRATION"]:raise RuntimeError("task_cleanup_live_baseline_changed")
            deploy["verify_production_sha_history"](repo,previous,build)
            observed=deploy["remote_python"](ssh,TASK_CLEANUP_FILE_PROBE,timeout=60)
            assert_task_cleanup_module_delta(operation,manifest,observed)
            args=dict(task_cleanup_completed=True,build=build,previous=previous,plan=plan,archive_sha=digest,operation=operation,approval_sha=approval_sha)
            with reserved_completed_coordinator(ssh,deploy,repo,args,templates) as session:
                transfer_exclusive(ssh,archive,deploy["PROJECT_ROOT"]+"/config/account-upload-"+build+".tar.gz")
                session.execute();result=session.result()
            return dict(result,health=deploy["verify_public"](build))


def execute_purged_task_runtime(repo, previous, plan, operation_path, operation_sha, approval_sha, template_path, template_sha):
    """Only the literal acknowledged-purge runtime CLI selects this zero-DML path."""
    if (not re.fullmatch(r"[a-f0-9]{40}", previous or "") or
            any(not re.fullmatch(r"[a-f0-9]{64}", v or "") for v in (plan,operation_sha,approval_sha,template_sha))):
        raise RuntimeError("task_cleanup_purged_runtime_sha_required")
    raw=pathlib.Path(operation_path).read_bytes();raw_templates=pathlib.Path(template_path).read_bytes()
    if len(raw)>1024*1024 or hashlib.sha256(raw).hexdigest()!=operation_sha or len(raw_templates)>16*1024*1024 or hashlib.sha256(raw_templates).hexdigest()!=template_sha:
        raise RuntimeError("task_cleanup_purged_runtime_inputs_changed")
    scripts=repo/"scripts"
    coordinator=runpy.run_path(str(scripts/SOURCES["coordinator"]))
    operation=json.loads(raw)
    operation=coordinator["validate_task_cleanup_operation"](operation,operation.get("build_sha"))
    deploy=runpy.run_path(str(scripts/"deploy-baota.py"))
    if (deploy["HOST"]!="192.168.1.220" or deploy["PROJECT_ROOT"]!="/www/wwwroot/ai选品" or deploy["CREDENTIAL_TARGET"]!="ssh@192.168.1.220:22/root"):
        raise RuntimeError("task_cleanup_fixed_host_required")
    verify_task_cleanup_schema_binding(repo,deploy["local_node_executable"](),operation)
    package=runpy.run_path(str(scripts/SOURCES["package"]))
    with tempfile.TemporaryDirectory(prefix="scoutops-purged-runtime-package-") as temporary:
        archive=pathlib.Path(temporary)/"node-runtime.tar.gz"
        artifact=package["build_node_only_archive"](repo,plan,archive);build=artifact["build_sha"]
        operation=coordinator["validate_task_cleanup_operation"](operation,build)
        if build==previous or artifact.get("runtime_scope")!="node_only":raise RuntimeError("task_cleanup_purged_runtime_package_invalid")
        import tarfile
        with tarfile.open(archive,"r:gz") as packaged:manifest=json.loads(packaged.extractfile("manifest.json").read())
        with tarfile.open(archive,"r:gz") as packaged:manifest_sha=hashlib.sha256(packaged.extractfile("manifest.json").read()).hexdigest()
        templates=runpy.run_path(str(scripts/"baota-task-purged-runtime-reserved.py"))["validate_templates"](json.loads(raw_templates),build,manifest_sha)
        digest=hashlib.sha256(archive.read_bytes()).hexdigest()
        with project_ssh(deploy) as ssh:
            actual=deploy["remote_python"](ssh,deploy["production_identity_source"](),timeout=20)
            if actual["build_sha"]!=previous or actual["migration_version"]!=package["MIGRATION"]:raise RuntimeError("task_cleanup_live_baseline_changed")
            deploy["verify_production_sha_history"](repo,previous,build)
            observed=deploy["remote_python"](ssh,TASK_CLEANUP_FILE_PROBE,timeout=60)
            assert_task_cleanup_module_delta(operation,manifest,observed)
            args=dict(task_cleanup_purged_runtime=True,build=build,previous=previous,plan=plan,archive_sha=digest,operation=operation,approval_sha=approval_sha)
            with reserved_purged_runtime_coordinator(ssh,deploy,repo,args,templates) as session:
                transfer_exclusive(ssh,archive,deploy["PROJECT_ROOT"]+"/config/account-upload-"+build+".tar.gz")
                session.execute();result=session.result()
            return dict(result,health=deploy["verify_public"](build))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--execute", action="store_true")
    action.add_argument("--css-regression-only", action="store_true")
    action.add_argument("--ai-settings-route-only", action="store_true")
    action.add_argument("--ai-settings-navigation-only", action="store_true")
    action.add_argument("--ai-settings-independent", action="store_true")
    action.add_argument("--ai-settings-history", action="store_true")
    action.add_argument("--ai-settings-configurations", action="store_true")
    action.add_argument("--ai-settings-inference", action="store_true")
    action.add_argument("--task-cleanup-purged-runtime-node-only", action="store_true")
    action.add_argument("--task-cleanup-completed-node-only", action="store_true")
    action.add_argument("--task-cleanup-node-only", action="store_true")
    action.add_argument("--task-cleanup-rebase-node-only", action="store_true")
    action.add_argument("--task-cleanup-dba-rebase-node-only", action="store_true")
    action.add_argument("--amazon-intake-only", action="store_true")
    action.add_argument("--amazon-region-only", action="store_true")
    action.add_argument("--amazon-cookie-session", action="store_true")
    action.add_argument("--amazon-cookie-session-frontend", action="store_true")
    action.add_argument("--inspect-crawler", action="store_true")
    action.add_argument("--continue-evidence-suffix", action="store_true")
    action.add_argument("--recover-retired-runtime", action="store_true")
    action.add_argument("--frontend-only", action="store_true")
    action.add_argument("--admin-presentation-only", action="store_true")
    action.add_argument("--opportunity-score-clock-only", action="store_true")
    action.add_argument("--collection-controls-node", action="store_true")
    action.add_argument("--collection-controls-node-rollback", action="store_true")
    action.add_argument("--collection-executor-only", action="store_true")
    action.add_argument("--collection-executor-rollback", action="store_true")
    action.add_argument("--collection-browser-only", action="store_true")
    action.add_argument("--collection-browser-rollback", action="store_true")
    action.add_argument("--collection-executor-lock-only", action="store_true")
    action.add_argument("--collection-executor-lock-rollback", action="store_true")
    action.add_argument("--collection-evidence-only", action="store_true")
    action.add_argument("--collection-evidence-rollback", action="store_true")
    action.add_argument("--collection-rank-only", action="store_true")
    action.add_argument("--collection-rank-rollback", action="store_true")
    action.add_argument("--collection-detail-only", action="store_true")
    action.add_argument("--collection-detail-rollback", action="store_true")
    action.add_argument("--collection-detail-canonical-only", action="store_true")
    action.add_argument("--collection-detail-canonical-rollback", action="store_true")
    action.add_argument("--collection-lan-rate-only", action="store_true")
    action.add_argument("--collection-lan-rate-rollback", action="store_true")
    action.add_argument("--collection-lan-health-only", action="store_true")
    action.add_argument("--collection-lan-health-rollback", action="store_true")
    action.add_argument("--collection-model-hold-only", action="store_true")
    action.add_argument("--collection-model-hold-rollback", action="store_true")
    action.add_argument("--collection-search-ready-only", action="store_true")
    action.add_argument("--collection-search-ready-rollback", action="store_true")
    action.add_argument("--collection-maintenance-bootstrap", action="store_true")
    action.add_argument("--collection-dual-health-only", action="store_true")
    action.add_argument("--collection-dual-health-rollback", action="store_true")
    action.add_argument("--collection-manual-frame-only", action="store_true")
    action.add_argument("--collection-manual-frame-rollback", action="store_true")
    action.add_argument("--collection-viewport-evidence-only", action="store_true")
    action.add_argument("--collection-viewport-evidence-rollback", action="store_true")
    action.add_argument("--collection-screenshot-wait-only", action="store_true")
    action.add_argument("--collection-screenshot-wait-rollback", action="store_true")
    action.add_argument("--collection-capture-trace-only", action="store_true")
    action.add_argument("--collection-capture-trace-rollback", action="store_true")
    action.add_argument("--collection-checkpoint-only", action="store_true")
    action.add_argument("--collection-checkpoint-rollback", action="store_true")
    action.add_argument("--collection-sponsored-empty-only", action="store_true")
    action.add_argument("--collection-sponsored-empty-rollback", action="store_true")
    action.add_argument("--collection-python-transport-only", action="store_true")
    action.add_argument("--collection-python-transport-rollback", action="store_true")
    action.add_argument("--collection-relation-key-only", action="store_true")
    action.add_argument("--collection-relation-key-rollback", action="store_true")
    action.add_argument("--collection-delivery-ready-only", action="store_true")
    action.add_argument("--collection-delivery-ready-rollback", action="store_true")
    action.add_argument("--collection-delivery-observe-only", action="store_true")
    action.add_argument("--collection-delivery-observe-rollback", action="store_true")
    action.add_argument("--collection-manual-waf-only", action="store_true")
    action.add_argument("--collection-manual-waf-rollback", action="store_true")
    action.add_argument("--collection-handoff-routes-only", action="store_true")
    action.add_argument("--collection-handoff-routes-rollback", action="store_true")
    action.add_argument("--collection-handoff-only", action="store_true")
    action.add_argument("--collection-handoff-rollback", action="store_true")
    action.add_argument("--collection-delivery-daily-only", action="store_true")
    action.add_argument("--collection-delivery-daily-rollback", action="store_true")
    action.add_argument("--collection-controls-frontend", action="store_true")
    action.add_argument("--collection-intake-switch-only", action="store_true")
    action.add_argument("--trend-projection-only", action="store_true")
    action.add_argument("--scheduler-stagger-only", action="store_true")
    action.add_argument("--scheduler-rollback-only", action="store_true")
    action.add_argument("--report-worker-only", action="store_true")
    action.add_argument("--amazon-health-api-only", action="store_true")
    action.add_argument("--amazon-health-audit-only", action="store_true")
    action.add_argument("--report-worker-rollback-only", action="store_true")
    parser.add_argument("--ai-settings-resume-receipt")
    parser.add_argument("--expected-previous-sha")
    parser.add_argument("--expected-module-sha256")
    parser.add_argument("--expected-scheduler-sha256")
    parser.add_argument("--expected-registry-sha256")
    parser.add_argument("--plan-sha256")
    parser.add_argument("--interrupted-build-sha")
    parser.add_argument("--interrupted-plan-sha256")
    parser.add_argument("--sealed-records")
    parser.add_argument("--task-cleanup-operation")
    parser.add_argument("--task-cleanup-operation-sha256")
    parser.add_argument("--task-cleanup-approval-sha256")
    parser.add_argument("--task-cleanup-rebase-approval-sha256")
    parser.add_argument("--task-cleanup-dba-approval-sha256")
    parser.add_argument("--task-cleanup-dba-maintenance-approval-sha256")
    parser.add_argument("--task-cleanup-purged-runtime-receipt-templates")
    parser.add_argument("--task-cleanup-purged-runtime-receipt-templates-sha256")
    parser.add_argument("--task-cleanup-completed-receipt-templates")
    parser.add_argument("--task-cleanup-completed-receipt-templates-sha256")
    parser.add_argument("--task-cleanup-dba-receipt-templates")
    parser.add_argument("--task-cleanup-dba-receipt-templates-sha256")
    scripts = pathlib.Path(__file__).resolve().parent
    args = parser.parse_args()
    if args.css_regression_only:
        css = runpy.run_path(str(scripts / "baota-css-regression-release.py"))
        allowed = {"css_regression_only", "expected_previous_sha"}
        if (args.expected_previous_sha != css["BASE"]
                or any(value for key, value in vars(args).items() if key not in allowed)):
            parser.error("CSS regression requires exact runtime base; no migration or other action")
        print(json.dumps(css["publish"](scripts.parent,
            runpy.run_path(str(scripts / "deploy-baota.py")), project_ssh, transfer_exclusive)))
        return

    if args.amazon_intake_only:
        region = runpy.run_path(str(pathlib.Path(__file__).resolve().parent / "baota-amazon-intake-release.py"))
        allowed = {"amazon_intake_only", "expected_previous_sha", "expected_module_sha256"}
        if (any(value for key, value in vars(args).items() if key not in allowed)
                or args.expected_previous_sha != region["BASE"]
                or args.expected_module_sha256 != region["BEFORE"][region["ENGINE"]]):
            parser.error("Amazon intake release requires exact current runtime and engine; no other actions")
        print(json.dumps(region["publish"](pathlib.Path(__file__).resolve().parent.parent,
            runpy.run_path(str(pathlib.Path(__file__).resolve().parent / "deploy-baota.py")),
            project_ssh, transfer_exclusive)))
        return

    if args.amazon_region_only:
        region = runpy.run_path(str(pathlib.Path(__file__).resolve().parent / "baota-amazon-region-release.py"))
        allowed = {"amazon_region_only", "expected_previous_sha", "expected_module_sha256"}
        if (any(value for key, value in vars(args).items() if key not in allowed)
                or args.expected_previous_sha != region["BASE"]
                or args.expected_module_sha256 != region["BEFORE"][region["ENGINE"]]):
            parser.error("Amazon region release requires exact current runtime and engine; no other actions")
        print(json.dumps(region["publish"](pathlib.Path(__file__).resolve().parent.parent,
            runpy.run_path(str(pathlib.Path(__file__).resolve().parent / "deploy-baota.py")),
            project_ssh, transfer_exclusive)))
        return

    purged_templates=(args.task_cleanup_purged_runtime_receipt_templates,args.task_cleanup_purged_runtime_receipt_templates_sha256)
    if any(purged_templates) and (not args.task_cleanup_purged_runtime_node_only or not all(purged_templates)):
        parser.error("Purged runtime receipts require explicit runtime-only action, path and exact SHA")
    if args.task_cleanup_purged_runtime_node_only:
        required=(args.expected_previous_sha,args.plan_sha256,args.task_cleanup_operation,args.task_cleanup_operation_sha256,args.task_cleanup_approval_sha256,*purged_templates)
        forbidden=(args.task_cleanup_rebase_approval_sha256,args.task_cleanup_dba_approval_sha256,args.task_cleanup_dba_maintenance_approval_sha256,args.task_cleanup_dba_receipt_templates,args.task_cleanup_dba_receipt_templates_sha256,args.task_cleanup_completed_receipt_templates,args.task_cleanup_completed_receipt_templates_sha256,args.interrupted_build_sha,args.interrupted_plan_sha256,args.sealed_records,args.expected_module_sha256,args.expected_scheduler_sha256,args.expected_registry_sha256,args.ai_settings_resume_receipt)
        if not all(required) or any(forbidden):parser.error("Acknowledged-purge runtime-only action requires exact inputs; no cleanup/rebase/DBA/Worker alternatives")
        print(json.dumps(execute_purged_task_runtime(scripts.parent,*required)))
        return
    completed_templates=(args.task_cleanup_completed_receipt_templates,args.task_cleanup_completed_receipt_templates_sha256)
    if any(completed_templates) and (not args.task_cleanup_completed_node_only or not all(completed_templates)):
        parser.error("Completed receipts require explicit completed action, template path and exact SHA")
    if args.task_cleanup_completed_node_only:
        required=(args.expected_previous_sha,args.plan_sha256,args.task_cleanup_operation,args.task_cleanup_operation_sha256,args.task_cleanup_approval_sha256,*completed_templates)
        forbidden=(args.task_cleanup_rebase_approval_sha256,args.task_cleanup_dba_approval_sha256,args.task_cleanup_dba_maintenance_approval_sha256,args.task_cleanup_dba_receipt_templates,args.task_cleanup_dba_receipt_templates_sha256,args.interrupted_build_sha,args.interrupted_plan_sha256,args.sealed_records,args.expected_module_sha256,args.expected_scheduler_sha256,args.expected_registry_sha256,args.ai_settings_resume_receipt)
        if not all(required) or any(forbidden):parser.error("Completed continuation requires exact operation/cleanup/templates/base/plan; no DBA, rebase, recovery or Worker flags")
        print(json.dumps(execute_completed_task_cleanup(scripts.parent,*required)))
        return
    if args.task_cleanup_rebase_approval_sha256 and not (args.task_cleanup_rebase_node_only or args.task_cleanup_dba_rebase_node_only):
        parser.error("Rebase approval requires the explicit --task-cleanup-rebase-node-only action")
    if args.task_cleanup_dba_approval_sha256 and not args.task_cleanup_dba_rebase_node_only:
        parser.error("DBA approval requires --task-cleanup-dba-rebase-node-only")
    if args.task_cleanup_dba_maintenance_approval_sha256 and not args.task_cleanup_dba_rebase_node_only:
        parser.error("DBA maintenance approval requires --task-cleanup-dba-rebase-node-only")
    receipt_args = (args.task_cleanup_dba_receipt_templates, args.task_cleanup_dba_receipt_templates_sha256)
    if any(receipt_args) and (not args.task_cleanup_dba_rebase_node_only or not all(receipt_args)):
        parser.error("Reserved receipts require explicit DBA action, template path and exact SHA")
    if args.opportunity_score_clock_only:
        if any((args.plan_sha256, args.expected_previous_sha, args.ai_settings_resume_receipt,
                args.task_cleanup_operation, args.task_cleanup_approval_sha256, args.task_cleanup_operation_sha256,
                args.interrupted_build_sha, args.interrupted_plan_sha256, args.sealed_records,
                args.expected_module_sha256, args.expected_scheduler_sha256, args.expected_registry_sha256)):
            parser.error("Score clock repair accepts no migration, cleanup, resume or arbitrary module arguments")
        deploy = runpy.run_path(str(scripts / "deploy-baota.py"))
        clock = runpy.run_path(str(scripts / "baota-score-clock-release.py"))
        print(json.dumps(clock["publish"](scripts.parent, deploy, project_ssh, transfer_exclusive)))
        return
    if args.admin_presentation_only:
        if any((args.plan_sha256, args.expected_previous_sha, args.ai_settings_resume_receipt,
                args.task_cleanup_operation, args.task_cleanup_approval_sha256, args.task_cleanup_operation_sha256,
                args.interrupted_build_sha, args.interrupted_plan_sha256, args.sealed_records,
                args.expected_module_sha256, args.expected_scheduler_sha256, args.expected_registry_sha256)):
            parser.error("Administrator presentation accepts no runtime, migration or cleanup arguments")
        deploy = runpy.run_path(str(scripts / "deploy-baota.py"))
        presentation = runpy.run_path(str(scripts / "baota-admin-presentation-release.py"))
        print(json.dumps(presentation["publish"](scripts.parent, deploy, project_ssh, transfer_exclusive)))
        return

    scripts = pathlib.Path(__file__).resolve().parent
    if args.ai_settings_independent or args.ai_settings_navigation_only or args.ai_settings_route_only or args.ai_settings_history or args.ai_settings_configurations or args.ai_settings_inference:
        if any((args.expected_previous_sha, args.plan_sha256, args.expected_module_sha256,
                args.expected_scheduler_sha256, args.expected_registry_sha256,
                args.task_cleanup_operation, args.task_cleanup_operation_sha256,
                args.task_cleanup_approval_sha256, args.interrupted_build_sha,
                args.interrupted_plan_sha256, args.sealed_records)):
            parser.error("AI settings independent release accepts no migration, cleanup or Worker-action parameters")
        deploy = runpy.run_path(str(scripts / "deploy-baota.py"))
        if args.ai_settings_inference:
            if args.ai_settings_resume_receipt:
                parser.error("AI inference release cannot blindly resume")
            inference = runpy.run_path(str(scripts / "baota-admin-ai-inference-release.py"))
            print(json.dumps(inference["publish"](scripts.parent, deploy, project_ssh, transfer_exclusive)))
            return
        if args.ai_settings_configurations:
            if args.ai_settings_resume_receipt:
                parser.error("Named AI configurations release cannot blindly resume")
            configurations = runpy.run_path(str(scripts / "baota-admin-ai-configurations-release.py"))
            print(json.dumps(configurations["publish"](scripts.parent, deploy, project_ssh, transfer_exclusive)))
            return
        if args.ai_settings_history:
            if args.ai_settings_resume_receipt:
                parser.error("AI history release cannot blindly resume a previous install")
            history = runpy.run_path(str(scripts / "baota-admin-ai-history-release.py"))
            print(json.dumps(history["publish"](scripts.parent, deploy, project_ssh, transfer_exclusive)))
            return
        if args.ai_settings_route_only:
            if args.ai_settings_resume_receipt:
                parser.error("Native AI route cannot resume Node publication")
            native = runpy.run_path(str(scripts / "baota-admin-ai-navigation.py"))
            print(json.dumps(native["publish_route"](scripts.parent, deploy, project_ssh)))
            return
        if args.ai_settings_navigation_only:
            if args.ai_settings_resume_receipt:
                parser.error("Native AI navigation cannot resume Node publication")
            native = runpy.run_path(str(scripts / "baota-admin-ai-navigation.py"))
            print(json.dumps(native["publish"](scripts.parent, deploy, project_ssh, transfer_exclusive)))
            return
        ai = runpy.run_path(str(scripts / "baota-admin-ai-release.py"))
        if args.ai_settings_resume_receipt:
            result = ai["resume_publish"](scripts.parent, pathlib.Path(args.ai_settings_resume_receipt), deploy, project_ssh, transfer_exclusive)
        else:
            result = ai["publish"](scripts.parent, deploy, project_ssh, transfer_exclusive)
        print(json.dumps(result))
        return
    if args.ai_settings_resume_receipt:
        parser.error("--ai-settings-resume-receipt requires --ai-settings-independent")
    suffix_args = (args.interrupted_build_sha, args.interrupted_plan_sha256, args.sealed_records)
    if not (args.continue_evidence_suffix or args.recover_retired_runtime) and any(suffix_args):
        parser.error("interruption arguments require a cutover recovery action")
    task_args = (args.task_cleanup_operation, args.task_cleanup_operation_sha256, args.task_cleanup_approval_sha256)
    if args.task_cleanup_node_only or args.task_cleanup_rebase_node_only or args.task_cleanup_dba_rebase_node_only:
        if (not all(task_args) or not args.expected_previous_sha or not args.plan_sha256 or
                any((args.expected_module_sha256, args.expected_scheduler_sha256, args.expected_registry_sha256))):
            parser.error("task cleanup requires exact operation/approval/base/plan SHA bindings; no Worker flags")
        if args.task_cleanup_dba_rebase_node_only and all(receipt_args):
            if any((args.task_cleanup_rebase_approval_sha256, args.task_cleanup_dba_approval_sha256,
                    args.task_cleanup_dba_maintenance_approval_sha256)):
                parser.error("Reserved templates cannot mix pre-issued PID-bound approval hashes")
            print(json.dumps(execute_task_cleanup(scripts.parent, args.expected_previous_sha, args.plan_sha256,
                *task_args, rebase=True, dba_rebase=True, receipt_templates_path=receipt_args[0],
                receipt_templates_sha=receipt_args[1])))
        elif args.task_cleanup_rebase_node_only or args.task_cleanup_dba_rebase_node_only:
            if not args.task_cleanup_rebase_approval_sha256:
                parser.error("Rebase cleanup requires its separate approval SHA")
            if args.task_cleanup_dba_rebase_node_only and not args.task_cleanup_dba_approval_sha256:
                parser.error("DBA rebase requires --task-cleanup-dba-approval-sha256")
            if args.task_cleanup_dba_rebase_node_only and not args.task_cleanup_dba_maintenance_approval_sha256:
                parser.error("DBA rebase requires separate temporary account-management approval")
            print(json.dumps(execute_task_cleanup(scripts.parent, args.expected_previous_sha, args.plan_sha256,
                *task_args, rebase=True, rebase_approval_sha=args.task_cleanup_rebase_approval_sha256,
                dba_rebase=args.task_cleanup_dba_rebase_node_only, dba_approval_sha=args.task_cleanup_dba_approval_sha256,
                dba_maintenance_sha=args.task_cleanup_dba_maintenance_approval_sha256)))
        else:
            print(json.dumps(execute_task_cleanup(scripts.parent, args.expected_previous_sha, args.plan_sha256, *task_args)))
        return
    if any(task_args):
        parser.error("task cleanup inputs require --task-cleanup-node-only")
    if args.collection_intake_switch_only:
        if args.plan_sha256:
            parser.error("Intake switch release does not execute migrations")
        intake = runpy.run_path(str(scripts / "baota-collection-intake-release.py"))
        print(json.dumps(intake["publish"](scripts.parent, args.expected_previous_sha,
              args.expected_module_sha256, runpy.run_path(str(scripts / "deploy-baota.py")), project_ssh)))
        return
    if args.amazon_cookie_session or args.amazon_cookie_session_frontend:
        cookie = runpy.run_path(str(scripts / "baota-amazon-cookie-release.py"))
        if (args.expected_previous_sha != cookie["RUNTIME_BASE"] or
                args.expected_module_sha256 != cookie["BASE_HASHES"][cookie["ENGINE"]] or args.plan_sha256):
            parser.error("Cookie release requires exact runtime/engine baseline; no migrations")
        print(json.dumps(cookie["publish"](scripts.parent, deploy=runpy.run_path(str(scripts / "deploy-baota.py")),
              ssh_connection=project_ssh, transfer=transfer_exclusive,
              frontend_only=args.amazon_cookie_session_frontend)))
        return
    scheduler_only = args.scheduler_stagger_only or args.scheduler_rollback_only
    report_action = "apply" if args.report_worker_only else "restore" if args.report_worker_rollback_only else None
    collection = "apply" if args.collection_controls_node else "restore" if args.collection_controls_node_rollback else None
    if args.collection_executor_only or args.collection_executor_rollback:
        collection = "executor" if args.collection_executor_only else "executor_restore"
    if args.collection_browser_only or args.collection_browser_rollback:
        collection = "browser" if args.collection_browser_only else "browser_restore"
    if args.collection_executor_lock_only or args.collection_executor_lock_rollback:
        collection = "executor_lock" if args.collection_executor_lock_only else "executor_lock_restore"
    if args.collection_evidence_only or args.collection_evidence_rollback:
        collection = "evidence" if args.collection_evidence_only else "evidence_restore"
    if args.collection_rank_only or args.collection_rank_rollback:
        collection = "rank" if args.collection_rank_only else "rank_restore"
    if args.collection_detail_only or args.collection_detail_rollback:
        collection = "detail" if args.collection_detail_only else "detail_restore"
    if args.collection_detail_canonical_only or args.collection_detail_canonical_rollback:
        collection = "detail_canonical" if args.collection_detail_canonical_only else "detail_canonical_restore"
    if args.collection_lan_rate_only or args.collection_lan_rate_rollback:
        collection = "lan_rate" if args.collection_lan_rate_only else "lan_rate_restore"
    if args.collection_lan_health_only or args.collection_lan_health_rollback:
        collection = "lan_health" if args.collection_lan_health_only else "lan_health_restore"
    if args.collection_model_hold_only or args.collection_model_hold_rollback:
        collection = "model_hold" if args.collection_model_hold_only else "model_hold_restore"
    if args.collection_delivery_daily_only or args.collection_delivery_daily_rollback:
        collection = "delivery_daily" if args.collection_delivery_daily_only else "delivery_daily_restore"
    if args.collection_handoff_only or args.collection_handoff_rollback:
        collection = "handoff" if args.collection_handoff_only else "handoff_restore"
    if args.collection_handoff_routes_only or args.collection_handoff_routes_rollback:
        collection = "handoff_routes" if args.collection_handoff_routes_only else "handoff_routes_restore"
    if args.collection_manual_waf_only or args.collection_manual_waf_rollback:
        collection = "manual_waf" if args.collection_manual_waf_only else "manual_waf_restore"
    if args.collection_delivery_observe_only or args.collection_delivery_observe_rollback:
        collection = "delivery_observe" if args.collection_delivery_observe_only else "delivery_observe_restore"
    if args.collection_delivery_ready_only or args.collection_delivery_ready_rollback:
        collection = "delivery_ready" if args.collection_delivery_ready_only else "delivery_ready_restore"
    if args.collection_search_ready_only or args.collection_search_ready_rollback:
        collection = "search_ready" if args.collection_search_ready_only else "search_ready_restore"
    if args.collection_relation_key_only or args.collection_relation_key_rollback:
        collection = "relation_key" if args.collection_relation_key_only else "relation_key_restore"
    if args.collection_python_transport_only or args.collection_python_transport_rollback:
        collection = "python_transport" if args.collection_python_transport_only else "python_transport_restore"
    if args.collection_sponsored_empty_only or args.collection_sponsored_empty_rollback:
        collection = "sponsored_empty" if args.collection_sponsored_empty_only else "sponsored_empty_restore"
    if args.collection_checkpoint_only or args.collection_checkpoint_rollback:
        collection = "checkpoint" if args.collection_checkpoint_only else "checkpoint_restore"
    if args.collection_dual_health_only or args.collection_dual_health_rollback:
        collection = "dual_health" if args.collection_dual_health_only else "dual_health_restore"
    if args.collection_maintenance_bootstrap:
        collection = "maintenance_bootstrap"
    if args.collection_capture_trace_only or args.collection_capture_trace_rollback:
        collection = "capture_trace" if args.collection_capture_trace_only else "capture_trace_restore"
    if args.collection_screenshot_wait_only or args.collection_screenshot_wait_rollback:
        collection = "screenshot_wait" if args.collection_screenshot_wait_only else "screenshot_wait_restore"
    if args.collection_viewport_evidence_only or args.collection_viewport_evidence_rollback:
        collection = "viewport_evidence" if args.collection_viewport_evidence_only else "viewport_evidence_restore"
    if args.collection_manual_frame_only or args.collection_manual_frame_rollback:
        collection = "manual_frame" if args.collection_manual_frame_only else "manual_frame_restore"
    worker_only = (args.trend_projection_only or scheduler_only or report_action is not None
                   or args.amazon_health_api_only or args.amazon_health_audit_only or collection is not None)
    if args.expected_module_sha256 and not worker_only:
        parser.error("--expected-module-sha256 requires a Worker module release")
    scheduler_hashes = (args.expected_scheduler_sha256, args.expected_registry_sha256)
    if scheduler_only != bool(all(scheduler_hashes)) or (
        not scheduler_only and any(scheduler_hashes)
    ):
        parser.error("Scheduler releases require both expected scheduler and registry hashes")
    if worker_only:
        if args.plan_sha256 or not args.expected_previous_sha or not args.expected_module_sha256:
            parser.error("Worker module releases require expected base and module hashes and do not execute migrations")
        deploy = runpy.run_path(str(scripts / "deploy-baota.py"))
        trend = runpy.run_path(str(scripts / "baota-account-trend-release.py"))
        scheduler = dict(zip(trend["SCHEDULER_FILES"], scheduler_hashes)) if scheduler_only else None
        print(json.dumps(trend["publish"](scripts.parent, args.expected_previous_sha, args.expected_module_sha256,
                                         deploy, project_ssh, scheduler, args.scheduler_rollback_only, report_action,
                                         args.amazon_health_api_only, args.amazon_health_audit_only, collection)))
    elif args.frontend_only or args.collection_controls_frontend:
        if args.plan_sha256:
            parser.error("--frontend-only does not execute migrations")
        deploy = runpy.run_path(str(scripts / "deploy-baota.py"))
        static = runpy.run_path(str(scripts / "baota-account-static-release.py"))
        if args.collection_controls_frontend:
            modules = runpy.run_path(str(scripts / "baota-account-trend-release.py"))
            if args.expected_previous_sha != modules["REPORT_RUNTIME_BASE"]:
                parser.error("Collection controls require their pinned runtime baseline")
        else:
            modules = None
        print(json.dumps(static["deploy_static"](scripts.parent, args.expected_previous_sha,
                                                deploy, project_ssh, transfer_exclusive, modules)))
    elif args.inspect_crawler:
        if args.expected_previous_sha or args.plan_sha256:
            parser.error("--inspect-crawler does not accept release SHA arguments")
        deploy = runpy.run_path(str(scripts / "deploy-baota.py"))
        with project_ssh(deploy) as ssh:
            print(json.dumps(probe_standalone_crawler(ssh, deploy, scripts)))
    else:
        if not args.expected_previous_sha or not args.plan_sha256:
            parser.error("--execute requires both expected SHA arguments")
        identity = (runtime_recovery_identity if args.recover_retired_runtime
                    else evidence_suffix_identity if args.continue_evidence_suffix else None)
        suffix = identity(scripts.parent, args.expected_previous_sha, args.plan_sha256,
                          *suffix_args) if identity else None
        print(json.dumps(execute(scripts.parent, args.expected_previous_sha, args.plan_sha256, suffix)))


if __name__ == "__main__":
    main()
