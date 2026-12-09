"""Pinned Amazon-only eight-module overlay and0198migration via original coordinator."""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile

ROOT = "/www/wwwroot/ai选品"
BASE = "bcbb9986c5bf5ea58fe8368ca10f646b2d168e14"
SOURCE_BASE = "b5459527d6a1af5b42e22d9589ee5728b7893f73"
ENGINE = "apps/worker/dist/automatic-intake-capacity-policy.js"
BEFORE = {'apps/api/dist/collection-intake-service.js': '92818a6b62291cc95f94a6ed50b614a79804f6d0c1db078e7787319bc4076f6b', 'apps/api/dist/collection-intake-routes.js': '857b80fb8e77d7270398887244729d3944ef82385145b38de2d10c2b4c15b26c', 'apps/api/dist/bootstrap/create-provider-adapter-runtime.js': '9f653fa5ca88c7a22ae8a31c891d3211440cb16f6fabec72c616db280eff92de', 'apps/worker/dist/automatic-intake-capacity-policy.js': '059715ec7636e4081bf6cdd773f22277f9f7c06d879ef698d97900e3332c75cb', 'apps/worker/dist/automatic-source-scheduler.js': '818cc0b37ecd9d9dca60488a07d19f208feb9b4aaba615988f51ecef59ef6d0a', 'apps/worker/dist/core-collection-projection-worker.js': 'a109e36826c26b4724ef349597a0cf0a703a0457e0eff6e97adb0183cefe7f23', 'apps/worker/dist/intelligence-source-recovery.js': '733312bc55428edda8c17c839c328417334129b1af08dc74da4266385165a65f', 'apps/worker/dist/trend-projection-persistence.js': '2abfd80d63a5c15e727d0859031ef5375250d7607ef24703269344b5a6f3028b'}
FILES = frozenset(BEFORE)
SHA = lambda body: hashlib.sha256(body).hexdigest()
FINGERPRINT = "SHA256:omYsp4YswjE74Wcjse5JEUnK/anwwi5rVZc0J4WV2m4"
SOURCE_FILES = frozenset({n.replace("/dist/", "/src/")[:-3]+".ts" for n in BEFORE}) | frozenset({"apps/web/src/components/CollectionIntakeControl.vue","scripts/deploy-account-baota.py","scripts/baota-account-trend-release.py","scripts/baota-amazon-intake-release.py","scripts/amazon-intake-migration.mjs","database/migrations/0198_automatic_intake_source_scope.up.sql","database/migrations/0198_automatic_intake_source_scope.down.sql"})
MIGRATION = "database/migrations/0198_automatic_intake_source_scope.up.sql"
MIGRATION_SHA = "fe53c62710dbf502d16702a5ef49eed7522f56bd0d89e3a699e3d224dfe46f9b"

def validate_changes(names):
    if (not {"apps/worker/src/automatic-intake-capacity-policy.ts", "apps/api/src/collection-intake-service.ts"}.issubset(names)
            or any(n not in SOURCE_FILES and not n.startswith(("docs/", "tests/")) for n in names)):
        raise RuntimeError("amazon_intake_source_scope_invalid")

def prepare(root, package, read_file, ai):
    if (package.get("protocol") != "amazon-intake-v1" or package.get("runtime_base") != BASE
            or set(package.get("files", {})) != FILES
            or not re.fullmatch(r"[a-f0-9]{40}", str(package.get("source_sha")))
            or ai["backend_inventory"](root) != package.get("backend_before")
            or any(package["backend_before"].get(n) != h for n, h in BEFORE.items())):
        raise RuntimeError("amazon_intake_package_or_baseline_changed")
    replacements = {}
    for name, item in package["files"].items():
        path = root / "backend" / name
        if path.is_symlink() or path.resolve(strict=True) != path or path.stat().st_nlink != 1:
            raise RuntimeError("amazon_intake_module_path_unsafe")
        old = read_file(path, 131072)
        body = base64.b64decode(item["content"], validate=True)
        if (item["before"] != BEFORE[name] or SHA(old) != BEFORE[name]
                or not 0 < len(body) <= 131072 or SHA(body) != item["after"]):
            raise RuntimeError("amazon_intake_module_payload_invalid")
        if body == old:
            raise RuntimeError("amazon_intake_required_change_missing")
        if body != old:
            replacements[path] = (body, SHA(old), SHA(body))
    return replacements, {}


def snapshot(root, ai, static):
    assets = {}
    for p in (root / "frontend/assets").iterdir():
        if (not p.is_file() or p.is_symlink() or p.stat().st_nlink != 1
                or not re.fullmatch(r"[A-Za-z0-9_.-]+", p.name)):
            raise RuntimeError("amazon_intake_existing_asset_unsafe")
        assets["assets/" + p.name] = SHA(p.read_bytes())
    return {
        "backend": ai["backend_inventory"](root),
        "env_before_sha256": SHA((root / "config/product_scout.env").read_bytes()),
        "release_sha256": SHA((root / "config/release.env").read_bytes()),
        "index_before": SHA((root / "frontend/index.html").read_bytes()),
        "baseline_assets": assets,
        "stable": {n: SHA((root / "frontend" / n).read_bytes()) for n in static["STABLE"]},
        "python": ai["python_identity"](root),
    }

def database(root, ai, source, action, plan=None):
    command=[ai["NODE"],"--env-file="+str(root/"config/product_scout.env"),"--env-file="+str(root/"config/release.env"),"--input-type=module","-",action,base64.b64encode(json.dumps(plan or {}).encode()).decode()]
    p=subprocess.run(command,input=source.encode(),cwd=root/"backend",capture_output=True,timeout=45)
    if p.returncode:
        try: detail=json.loads(p.stderr.decode().splitlines()[-1]).get("error")
        except (ValueError,IndexError): detail="unknown"
        if not re.fullmatch(r"[A-Za-z0-9_]+",str(detail)):detail="unknown"
        raise RuntimeError("amazon_intake_migration_"+detail)
    return json.loads(p.stdout)


def run_remote(upload, digest, modules):
    import sys
    sys.path[:0] = ["/www/server/panel", "/www/server/panel/class"]
    import public
    root = Path(ROOT)
    ai, trend, drain_ns, static = (modules[n] for n in ("ai", "trend", "drain", "static"))
    if (upload.parent != root / "runtime/tmp" or upload.is_symlink() or not upload.is_file()
            or not 0 < upload.stat().st_size <= 32 * 1024 * 1024 or SHA(upload.read_bytes()) != digest):
        raise RuntimeError("amazon_intake_upload_invalid")
    p = json.loads(upload.read_bytes())
    before = p["before"]
    node_package = dict(p, backend_before=before["backend"], env_before_sha256=before["env_before_sha256"])
    assert_objects(root, public)
    if p.get("migration_sha256") != MIGRATION_SHA or SHA(p.get("migration_sql", "").encode()) != MIGRATION_SHA:
        raise RuntimeError("amazon_intake_migration_digest_invalid")
    ai["control_health"](root, BASE)
    replacements, expected_env = prepare(root, node_package, lambda path, limit: path.read_bytes(), ai)
    body = base64.b64decode(p["frontend"], validate=True)
    if SHA(body) != p["frontend_sha256"]:
        raise RuntimeError("amazon_intake_frontend_digest_invalid")
    static["read_bundle"](body)
    expected = dict(before["backend"])
    expected.update({n: v["after"] for n, v in p["files"].items()})
    def protect(check_index=True):
        current = snapshot(root, ai, static)
        if (current["backend"] != expected or current["python"] != before["python"]
                or current["env_before_sha256"] != before["env_before_sha256"]
                or current["release_sha256"] != before["release_sha256"] or current["stable"] != before["stable"]
                or any(current["baseline_assets"].get(n) != h for n, h in before["baseline_assets"].items())
                or any(path.read_bytes() != value for path, value in expected_env.items())
                or check_index and current["index_before"] != before["index_before"]):
            raise RuntimeError("amazon_intake_protected_state_drift")
    if snapshot(root, ai, static) != before:
        raise RuntimeError("amazon_intake_before_snapshot_changed")
    drain = drain_ns["BaselineClaimDrain"](root, ai["NODE"])
    complete = False
    migration_started = False
    front = None
    front_created = False
    try:
        print("SCOUTOPS_INTAKE_PHASE=" + json.dumps({"phase": "pause_requested", "owner": drain.owner}), flush=True)
        drain.pause(); drain.drain(); drain.verify_final()
        migration_plan={"before":p["database_before"],"sql":p["migration_sql"],"sql_sha256":p["migration_sha256"]}
        if database(root,ai,p["migration_tool"],"probe") != p["database_before"]:
            raise RuntimeError("amazon_intake_database_changed_before_migration")
        import fcntl
        lockfd=os.open(root/"config/account-release.lock",os.O_RDWR|os.O_NOFOLLOW|os.O_NONBLOCK)
        with os.fdopen(lockfd,"r+b") as lock:
            assert_objects(root,public)
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            audit=root/"runtime/verification"/("amazon-intake-migration-"+p["source_sha"]+".jsonl")
            fd=os.open(audit,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600)
            with os.fdopen(fd,"w") as stream:
                json.dump({"phase":"prepared","owner":drain.owner,"before":p["database_before"],"migration_sha256":p["migration_sha256"]},stream);stream.write("\n");stream.flush();os.fsync(stream.fileno())
                migration_started=True
                migrated=database(root,ai,p["migration_tool"],"migrate",migration_plan)
                json.dump({"phase":"verified","after":migrated},stream);stream.write("\n");stream.flush();os.fsync(stream.fileno())
        print("SCOUTOPS_INTAKE_PHASE="+json.dumps({"phase":"migration_verified","row_count":migrated["row_count"],"rows_sha256":migrated["rows_sha256"]}),flush=True)
        drain.verify_final()
        trend["install"].__globals__["prepare_amazon_intake"] = lambda r, data, read: prepare(r, data, read, ai)
        node = trend["install"](ROOT, BASE, "", p["source_sha"], "", "", amazon_intake=node_package)
        print("SCOUTOPS_INTAKE_PHASE=" + json.dumps({"phase": "node_installed", "node": node}), flush=True)
        protect()
        database(root,ai,p["migration_tool"],"verify",migration_plan)
        drain.resume_owned(); drain.verify_active(BASE)
        ai["control_health"](root, BASE)
        front = root / "runtime/tmp" / ("amazon-intake-front-" + p["source_sha"] + ".tar.gz")
        fd = os.open(front, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        front_created = True
        with os.fdopen(fd, "wb") as stream:
            stream.write(body); stream.flush(); os.fsync(stream.fileno())
        def check(build, index=None, assets=None, scheduler=None):
            protect(check_index=index is None)
            return ai["control_health"](root, build, index, assets, scheduler)
        frontend = static["install"](root, front, p["frontend_sha256"], p["source_sha"], BASE, public, check,
                                     required_node={n: r["after"] for n, r in p["files"].items()})
        protect(check_index=False)
        receipt = {"status": True, "source_sha": p["source_sha"], "runtime_base_sha": BASE, "node": node,
                   "frontend": frontend, "claim_drain_samples": drain.samples, "python_identity_unchanged": before["python"],
                   "migration": migrated, "automatic_intake_enabled": False, "no_deadletter_replay": True,
                   "formal_amazon_health_verified": False}
        target = root / "runtime/verification" / ("amazon-intake-release-" + p["source_sha"] + ".json")
        fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as stream:
            json.dump(receipt, stream); stream.flush(); os.fsync(stream.fileno())
        complete = True
        return receipt
    finally:
        if not complete:
            print("SCOUTOPS_INTAKE_PHASE=" + json.dumps({"phase": "interrupted", "module_phase": trend.get("MODULE_PHASE"), "migration_started": migration_started, "owner": drain.owner}), flush=True)
            if trend.get("MODULE_PHASE") in (None, "not_installed"):
                drain.resume_owned()
        if front_created and front is not None and front.is_file() and not front.is_symlink() and SHA(front.read_bytes()) == p["frontend_sha256"]:
            front.unlink()

def publish(repo, deploy, ssh_connection, transfer):
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=repo).decode().strip()
    source = git("rev-parse", "HEAD")
    if (git("status", "--porcelain") or deploy["normalize_github_repository"](git("remote", "get-url", "origin")).lower() != deploy["EXPECTED_GITHUB_REPOSITORY"].lower()
            or git("ls-remote", "--exit-code", "origin", "refs/heads/main") != source + "\trefs/heads/main"):
        raise RuntimeError("amazon_intake_clean_remote_main_required")
    deploy["verify_production_sha_history"](repo, BASE, source)
    validate_changes(git("diff", "--name-only", SOURCE_BASE, source).splitlines())
    deploy["verify_local_source_preflight"](repo)
    for name in ("build",):
        subprocess.run([deploy["local_npm_executable"](), "run", name], cwd=repo, check=True)
    if git("status", "--porcelain") or git("rev-parse", "HEAD") != source:
        raise RuntimeError("amazon_intake_source_changed_during_build")
    scripts = repo / "scripts"
    contents = {n: (scripts / f).read_text(encoding="utf-8") for n, f in {
        "intake": "baota-amazon-intake-release.py", "ai": "baota-admin-ai-release.py",
        "trend": "baota-account-trend-release.py", "drain": "baota-account-claim-drain.py",
        "static": "baota-account-static-release.py"}.items()}
    with ssh_connection(deploy) as ssh:
        key = ssh.get_transport().get_remote_server_key()
        if "SHA256:" + base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=") != FINGERPRINT:
            raise RuntimeError("amazon_intake_host_changed")
        probe = "modules={}\n"
        for n in ("ai", "static", "intake"):
            probe += "ns={}\nexec(compile(" + repr(contents[n]) + ",'probe','exec'),ns)\nmodules[" + repr(n) + "]=ns\n"
        probe += "r=modules['intake']['Path'](" + repr(ROOT) + ")\nprint(modules['intake']['json'].dumps(modules['intake']['snapshot'](r,modules['ai'],modules['static'])))\n"
        si, so, se = ssh.exec_command(deploy["PANEL_PYTHON"] + " -B -", timeout=60)
        si.write(probe); si.channel.shutdown_write(); raw = so.read(); error = se.read(); status = so.channel.recv_exit_status()
        if status:
            raise RuntimeError("amazon_intake_snapshot_failed:" + SHA(error))
        before = json.loads(raw)
        migration_tool=(scripts/"amazon-intake-migration.mjs").read_text(encoding="utf-8-sig")
        database_before=database_remote_probe(ssh,deploy,contents,migration_tool)
        dist = repo / "apps/web/dist"
        bundle = io.BytesIO()
        with tarfile.open(fileobj=bundle, mode="w:gz") as tar:
            for path in sorted([dist / "index.html", *list((dist / "assets").iterdir())]):
                if not path.is_file() or path.is_symlink():
                    raise RuntimeError("amazon_intake_build_asset_invalid")
                data = path.read_bytes(); member = tarfile.TarInfo(path.relative_to(dist).as_posix())
                member.size = len(data); member.mode = 0o644; tar.addfile(member, io.BytesIO(data))
        frontend = bundle.getvalue()
        p = {"protocol": "amazon-intake-v1", "runtime_base": BASE, "source_sha": source,
             "database_before":database_before,"migration_tool":migration_tool,"migration_sql":(repo/MIGRATION).read_text(encoding="utf-8").replace("\r\n","\n"),"migration_sha256":SHA((repo/MIGRATION).read_text(encoding="utf-8").replace("\r\n","\n").encode()),
             "before": before, "frontend": base64.b64encode(frontend).decode(), "frontend_sha256": SHA(frontend),
             "files": {n: {"before": BEFORE[n], "after": SHA((repo / n).read_bytes()),
                           "content": base64.b64encode((repo / n).read_bytes()).decode()} for n in FILES}}
        with tempfile.TemporaryDirectory(prefix="scoutops-amazon-intake-release-") as temp:
            local = Path(temp) / "release.json"; local.write_bytes(json.dumps(p).encode())
            remote = ROOT + "/runtime/tmp/amazon-intake-" + source + ".json"; digest = SHA(local.read_bytes())
            transfer(ssh, local, remote)
            code = "contents=" + repr(contents) + "\nremote=" + repr(remote) + "\ndigest=" + repr(digest) + "\n" + '''from pathlib import Path
import json,hashlib
modules={}
try:
 for n,src in contents.items():
  ns={"__name__":"amazon_intake_"+n};exec(compile(src,n,"exec"),ns);modules[n]=ns
 result=modules["intake"]["run_remote"](Path(remote),digest,modules)
 print("SCOUTOPS_RESULT="+json.dumps(result),flush=True)
except Exception as exc:
 import re,sys
 message=str(exc)
 code=message if re.fullmatch(r"(?:amazon_intake|trend|account_release|admin_ai|frontend)_[a-z0-9_]+",message) else type(exc).__name__
 print("SCOUTOPS_INTAKE_ERROR="+code,file=sys.stderr,flush=True)
 raise SystemExit(1)
finally:
 p=Path(remote)
 if p.is_file() and not p.is_symlink() and hashlib.sha256(p.read_bytes()).hexdigest()==digest:p.unlink()
'''
            si, so, se = ssh.exec_command(deploy["PANEL_PYTHON"] + " -B -", timeout=None)
            si.write(code); si.channel.shutdown_write(); out = so.read().decode(); error = se.read(); status = so.channel.recv_exit_status()
            print(out, flush=True)
            rows = [x.split("=", 1)[1] for x in out.splitlines() if x.startswith("SCOUTOPS_RESULT=")]
            if status or len(rows) != 1:
                print(error.decode()[-3000:], file=__import__("sys").stderr)
                raise RuntimeError("amazon_intake_interrupted_inspect_phase_no_blind_retry")
            return json.loads(rows[0])

def database_remote_probe(ssh,deploy,contents,migration_tool):
    code="modules={}\n"
    for n in ("ai","intake"):
        code+="ns={}\nexec(compile("+repr(contents[n])+",'probe','exec'),ns)\nmodules["+repr(n)+"]=ns\n"
    code+="print(modules['intake']['json'].dumps(modules['intake']['database'](modules['intake']['Path']("+repr(ROOT)+"),modules['ai'],"+repr(migration_tool)+",'probe')))\n"
    si,so,se=ssh.exec_command(deploy["PANEL_PYTHON"]+" -B -",timeout=60);si.write(code);si.channel.shutdown_write();raw=so.read();err=se.read();status=so.channel.recv_exit_status()
    if status:raise RuntimeError("amazon_intake_readonly_probe_failed:"+SHA(err))
    value=json.loads(raw)
    if value["enabled_count"] or value["active_tasks"] or value["row_count"]!=6 or any(c["Field"]=="intake_scope" for c in value["columns"]):raise RuntimeError("amazon_intake_not_pristine")
    return value

def assert_objects(root, panel):
    import os,stat
    for path in (root,root/"config",root/"backend",root/"frontend",root/"python",root/"runtime",root/"runtime/tmp",root/"runtime/verification"):
        if not path.is_dir() or path.resolve(strict=True)!=path:raise RuntimeError("amazon_intake_unsafe_root")
    for path in (root,root/"config"):
        if path.stat().st_uid!=os.geteuid() or path.stat().st_mode&0o022:raise RuntimeError("amazon_intake_untrusted_root")
    lock=root/"config/account-release.lock"
    info=lock.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.geteuid() or info.st_nlink!=1 or info.st_mode&0o077:raise RuntimeError("amazon_intake_unsafe_lock")
    for key,kind,directory in (("ai选品","Node","backend"),("ai选品-python","Python","python")):
        row=panel.M("sites").where("name=?",(key,)).find()
        if (row.get("project_type"),row.get("path"))!=(kind,str(root/directory)):raise RuntimeError("amazon_intake_wrong_baota_project")
    site=panel.M("sites").where("id=?",(29,)).find()
    if (site.get("name"),site.get("path"))!=("midouai.medouai.com",str(root/"frontend")):raise RuntimeError("amazon_intake_wrong_site")
    for n in (5,12):
        if str(panel.M("crontab").where("id=?",(n,)).find().get("status"))!="0":raise RuntimeError("amazon_intake_backup_not_disabled")
    state=root/"config/account-release-state.json"
    if state.is_symlink() or state.stat().st_size>65536 or state.stat().st_nlink!=1:raise RuntimeError("amazon_intake_unsafe_ledger")
    last=json.loads(state.read_bytes().splitlines()[-1])
    if last.get("phase")!="runtime_ready" or last.get("build_sha")!=BASE:raise RuntimeError("amazon_intake_wrong_runtime_ledger")
