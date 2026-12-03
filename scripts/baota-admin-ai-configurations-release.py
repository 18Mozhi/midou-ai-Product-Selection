"""Paired named AI configurations release and dedicated write directory; Node only."""
import base64
from datetime import datetime, timezone
import hashlib
import io
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import tarfile
import tempfile
import time
import stat
ROOT = "/www/wwwroot/ai选品"
BASE = "1b622274a6871d9d1ac3986223359b539a82aa76"
FILES = frozenset({"packages/credentials/dist/ai-provider-settings.js", "packages/credentials/dist/ai-provider-settings.d.ts", "apps/api/dist/ai-provider-routes.js"})
BEFORE = {"packages/credentials/dist/ai-provider-settings.js":"e9f28a34c410a074f98944e4cf5bed3523a24e617cc7a95848605b05db5f1d6b", "apps/api/dist/ai-provider-routes.js":"0f9f20e116f45e172a65b80321553b2dc9955f6b50ecad9addc2797a0c4c63dd"}
sha = lambda body: hashlib.sha256(body).hexdigest()

def validate_directory_metadata(uid, gid, mode, expected_uid, expected_gid, symlink=False):
    if (type(expected_uid) is not int or expected_uid <= 0 or type(expected_gid) is not int or expected_gid <= 0
            or symlink or (uid, gid, mode) != (expected_uid, expected_gid, 0o700)):
        raise RuntimeError("ai_configurations_private_directory_unsafe")

def ensure_ai_directory(root, uid, gid):
    parent=root/"config"
    if parent.resolve(strict=True)!=parent or parent.stat().st_uid!=os.geteuid() or parent.stat().st_mode & 0o022:
        raise RuntimeError("ai_configurations_parent_unsafe")
    for name in ("ai-provider-settings.json","ai-provider-settings.json.lock","ai-provider-settings.configurations.json","ai-provider-settings.configurations.json.lock"):
        try: (parent/name).lstat()
        except FileNotFoundError: pass
        else: raise RuntimeError("ai_configurations_legacy_data_or_lock_requires_review")
    path=parent/"ai-provider"
    try:
        os.mkdir(path,0o700)
        os.chown(path,uid,gid,follow_symlinks=False)
    except FileExistsError: pass
    s=path.lstat()
    validate_directory_metadata(s.st_uid,s.st_gid,stat.S_IMODE(s.st_mode),uid,gid,path.is_symlink())
    if not stat.S_ISDIR(s.st_mode) or path.resolve(strict=True)!=path:
        raise RuntimeError("ai_configurations_private_directory_unsafe")
    return path

def prepare(root, package, read_file, ai):
    if set(package["files"])!=FILES or ai["backend_inventory"](root)!=package["backend_before"]:
        raise RuntimeError("ai_configurations_exact_modules_or_baseline_changed")
    if any(package["backend_before"].get(n)!=v for n,v in BEFORE.items()):
        raise RuntimeError("ai_configurations_formal_module_drift")
    replacements={}
    for name,record in package["files"].items():
        path=root/"backend"/name; before=package["backend_before"].get(name)
        if (record["before"]!=before or not re.fullmatch(r"[a-f0-9]{64}",str(before)) or path.is_symlink()
                or path.parent.resolve(strict=True)!=path.parent or sha(read_file(path,131072))!=before):
            raise RuntimeError("ai_configurations_module_binding_invalid")
        body=base64.b64decode(record["content"],validate=True)
        if not 0<len(body)<=131072 or sha(body)!=record["after"] or before==record["after"]:
            raise RuntimeError("ai_configurations_module_payload_invalid")
        replacements[path]=(body,before,record["after"])
    return replacements,{}

def run_remote(upload,digest,modules):
    import sys,urllib.request,urllib.error,fcntl
    sys.path[:0]=["/www/server/panel","/www/server/panel/class"]
    import public
    ai,trend,drain_ns,static=(modules[n] for n in ("ai","trend","drain","static"));root=Path(ROOT)
    if (upload.parent!=root/"runtime/tmp" or upload.is_symlink() or not 0<upload.stat().st_size<=32*1024*1024 or sha(upload.read_bytes())!=digest):
        raise RuntimeError("ai_configurations_upload_invalid")
    p=json.loads(upload.read_bytes())
    if not re.fullmatch(r"[a-f0-9]{40}",p["source_sha"]): raise RuntimeError("ai_configurations_source_invalid")
    ai["control_health"](root,BASE)
    prepare(root,p,lambda path,limit:path.read_bytes(),ai)
    if sha((root/"frontend/index.html").read_bytes())!=p["index_before"] or sha((root/"config/release.env").read_bytes())!=p["release_sha256"]:
        raise RuntimeError("ai_configurations_protected_state_drift")
    for name,expected in p["baseline_assets"].items():
        if not re.fullmatch(r"assets/[A-Za-z0-9_.-]+",name) or sha((root/"frontend"/name).read_bytes())!=expected:
            raise RuntimeError("ai_configurations_static_asset_drift")
    body=base64.b64decode(p["frontend"],validate=True)
    if sha(body)!=p["frontend_sha256"]: raise RuntimeError("ai_configurations_frontend_digest_invalid")
    static["read_bundle"](body)
    # Bind the actual API/Worker UID and GID; never grant writes over environment files.
    snapshot=json.loads((root/"runtime/backend-supervisor.json").read_bytes())
    identities=[]
    for role in ("api","worker"):
        pid=snapshot["processes"][role]["pid"];proc=Path('/proc')/str(pid)
        args=(proc/'cmdline').read_bytes().split(b'\0')
        if not ai["node_command_matches"](role,root,(proc/'cwd').resolve(),args): raise RuntimeError("ai_configurations_node_identity_invalid")
        st=proc.stat();identities.append((st.st_uid,st.st_gid))
    if len(set(identities))!=1: raise RuntimeError("ai_configurations_node_owner_mismatch")
    uid,gid=identities[0]
    # Explicit old setting overrides must be reviewed; do not print any env values.
    env=(root/'config/product_scout.env').read_text()
    if any(line.strip().startswith('AI_PROVIDER_SETTINGS_FILE=') and line.split('=',1)[1].strip().strip('\"\'') not in ('',str(root/'config/ai-provider/ai-provider-settings.json')) for line in env.splitlines()):
        raise RuntimeError("ai_configurations_explicit_old_path_requires_review")
    python_before=ai["python_identity"](root)
    drain=drain_ns["BaselineClaimDrain"](root,ai["NODE"]);complete=False;locks=[];front=None
    expected=dict(p['backend_before']);expected.update({n:r['after'] for n,r in p['files'].items()})
    def settings_identity():
        result={}
        for name in ('ai-provider-settings.json','ai-provider-settings.configurations.json'):
            path=root/'config/ai-provider'/name
            try:
                st=path.lstat()
                if path.is_symlink() or not stat.S_ISREG(st.st_mode) or st.st_nlink!=1 or st.st_mode & 0o077: raise RuntimeError('ai_configurations_settings_unsafe')
                result[name]=sha(path.read_bytes())
            except FileNotFoundError: result[name]=None
        return result
    saved=None
    try:
        print('SCOUTOPS_AI_PHASE='+json.dumps({'phase':'pause_requested','owner':drain.owner}),flush=True)
        drain.pause();drain.drain();drain.verify_final()
        parent_before=(root/'config').stat();private=ensure_ai_directory(root,uid,gid)
        if any(settings_identity().values()): raise RuntimeError('ai_configurations_existing_library_requires_review')
        for path in [private/'ai-provider-settings.json.lock',private/'ai-provider-settings.configurations.json.lock']:
            fd=os.open(path,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600);inode=os.fstat(fd).st_ino;os.close(fd);locks.append((path,inode))
        saved=settings_identity()
        if (root/'config').stat().st_mode!=parent_before.st_mode or (root/'config').stat().st_uid!=parent_before.st_uid:raise RuntimeError('ai_configurations_parent_permissions_changed')
        trend['install'].__globals__['prepare_admin_ai']=lambda r,p,read:prepare(r,p,read,ai)
        node=trend['install'](ROOT,BASE,'',p['source_sha'],'','',admin_ai=p)
        print('SCOUTOPS_AI_PHASE='+json.dumps({'phase':'node_installed','node':node}),flush=True)
        if ai['python_identity'](root)!=python_before or ai['backend_inventory'](root)!=expected or settings_identity()!=saved:raise RuntimeError('ai_configurations_post_node_drift')
        try:urllib.request.urlopen('https://midouai.medouai.com/api/v1/platform/ai-provider-settings/configurations',timeout=10).close()
        except urllib.error.HTTPError as error:
            if error.code!=401:raise RuntimeError('ai_configurations_route_not_registered') from None
        else:raise RuntimeError('ai_configurations_route_unprotected')
        drain.resume_owned();drain.verify_active(BASE)
        until=time.monotonic()+75
        while True:
            try:ai['control_health'](root,BASE);break
            except Exception:
                if time.monotonic()>=until:raise
                time.sleep(2)
        front=root/'runtime/tmp'/('admin-ai-configurations-front-'+p['source_sha']+'.tar.gz')
        fd=os.open(front,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600)
        with os.fdopen(fd,'wb') as stream:stream.write(body);stream.flush();os.fsync(stream.fileno())
        def check(build,index=None,assets=None,scheduler=None):
            if ai['backend_inventory'](root)!=expected or settings_identity()!=saved or ai['python_identity'](root)!=python_before:raise RuntimeError('ai_configurations_post_install_drift')
            return ai['control_health'](root,build,index,assets,scheduler)
        frontend=static['install'](root,front,p['frontend_sha256'],p['source_sha'],BASE,public,check,required_node={n:r['after'] for n,r in p['files'].items()})
        receipt={'status':True,'scope':'named AI configurations and dedicated write directory only','source_sha':p['source_sha'],'node':node,'frontend':frontend,'availability':check(BASE),'claim_drain_samples':drain.samples,'python_identity_unchanged':python_before,'settings_unchanged':saved,'private_directory':str(private),'private_owner':[uid,gid],'private_mode':'0700','parent_permissions_unchanged':True,'no_database_operation':True,'AI_inference_verified':False}
        target=root/'runtime/verification'/('admin-ai-configurations-release-'+p['source_sha']+'.json');fd=os.open(target,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600)
        with os.fdopen(fd,'w') as stream:json.dump(receipt,stream);stream.flush();os.fsync(stream.fileno())
        complete=True;return receipt
    finally:
        if not complete:
            print('SCOUTOPS_AI_PHASE='+json.dumps({'phase':'interrupted','module_phase':trend.get('MODULE_PHASE'),'owner':drain.owner}),flush=True)
            if trend['install'].__globals__.get('MODULE_PHASE') in (None,'not_installed'):drain.resume_owned()
        if front is not None and front.is_file() and not front.is_symlink() and sha(front.read_bytes())==p['frontend_sha256']:front.unlink()
        for path,inode in reversed(locks):
            if path.is_file() and not path.is_symlink() and path.stat().st_ino==inode:path.unlink()

def publish(repo, deploy, ssh_connection, transfer):
    if subprocess.check_output(["git","status","--porcelain"],cwd=repo).strip(): raise RuntimeError("ai_configurations_source_dirty")
    deploy["verify_local_source_preflight"](repo)
    identity = deploy["release_source_identity"](repo)
    for config in ("packages/credentials/tsconfig.json","apps/api/tsconfig.json"):
        subprocess.run([deploy["local_node_executable"](), str(repo/"node_modules/typescript/bin/tsc"), "-p",config],cwd=repo,check=True)
    for args in ([],):
        subprocess.run([deploy["local_node_executable"](),"scripts/build-admin-ai-native-frontend.mjs",*args],cwd=repo,check=True)
    ai = runpy.run_path(str(repo/"scripts/baota-admin-ai-release.py"))
    contents = {n:(repo/"scripts"/f).read_text(encoding="utf-8") for n,f in {
        "ai":"baota-admin-ai-release.py", "configurations":"baota-admin-ai-configurations-release.py", "trend":"baota-account-trend-release.py",
        "drain":"baota-account-claim-drain.py", "static":"baota-account-static-release.py"}.items()}
    with ssh_connection(deploy) as ssh:
        key = ssh.get_transport().get_remote_server_key()
        if "SHA256:"+base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=") != "SHA256:omYsp4YswjE74Wcjse5JEUnK/anwwi5rVZc0J4WV2m4":
            raise RuntimeError("ai_configurations_host_changed")
        probe = "ns={}\nexec(compile("+repr(contents["ai"])+",'ai','exec'),ns)\nr=ns['Path'](ns['ROOT'])\nprint(ns['json'].dumps({'backend':ns['backend_inventory'](r),'release':ns['sha']((r/'config/release.env').read_bytes())}))"
        si,so,se = ssh.exec_command(deploy["PANEL_PYTHON"]+" -B -"); si.write(probe); si.channel.shutdown_write()
        raw=so.read().decode(); err=se.read().decode(); ec=so.channel.recv_exit_status()
        if ec: raise RuntimeError("ai_configurations_readonly_inventory_failed")
        inv=json.loads(raw)
        with ssh.open_sftp() as sf:
            with sf.open(ROOT+"/frontend/index.html","rb") as stream: index=stream.read(262145)
            baseline_assets={}
            # Retain and bind every current static asset, not an old pre-feature graph.
            for entry in sf.listdir_attr(ROOT+"/frontend/assets"):
                if not re.fullmatch(r"[A-Za-z0-9_.-]+",entry.filename): raise RuntimeError("ai_configurations_asset_name_invalid")
                name="assets/"+entry.filename
                with sf.open(ROOT+"/frontend/"+name,"rb") as stream: body=stream.read(8*1024*1024+1)
                if len(body)>8*1024*1024: raise RuntimeError("ai_configurations_asset_too_large")
                baseline_assets[name]=sha(body)
        dist=repo/"apps/web/dist-ai-native"; bundle=io.BytesIO()
        paths=[dist/"index.html"]+list((dist/"assets").iterdir())
        with tarfile.open(fileobj=bundle,mode="w:gz") as tar:
            for path in sorted(paths):
                if not path.is_file(): continue
                body=path.read_bytes(); member=tarfile.TarInfo(path.relative_to(dist).as_posix())
                member.size=len(body);member.mode=0o644;tar.addfile(member,io.BytesIO(body))
        body=bundle.getvalue()
        package={"source_sha":identity["local_sha"], "frontend":base64.b64encode(body).decode(), "frontend_sha256":sha(body),
            "index_before":sha(index), "baseline_assets":baseline_assets, "backend_before":inv["backend"], "release_sha256":inv["release"],
            "files":{n:{"before":inv["backend"].get(n),"after":sha((repo/n).read_bytes()),"content":base64.b64encode((repo/n).read_bytes()).decode()} for n in FILES}}
        with tempfile.TemporaryDirectory(prefix="scoutops-ai-history-release-") as temp:
            local=Path(temp)/"release.json";local.write_text(json.dumps(package),encoding="utf-8")
            digest=sha(local.read_bytes());remote=ROOT+"/runtime/tmp/admin-ai-history-"+identity["local_sha"]+".json"
            transfer(ssh,local,remote)
            code="contents="+repr(contents)+"\nremote="+repr(remote)+"\ndigest="+repr(digest)+"\n"+'''from pathlib import Path
import json,hashlib
modules={}
try:
 for n,src in contents.items():
  ns={"__name__":"admin_ai_configurations_"+n};exec(compile(src,n,"exec"),ns);modules[n]=ns
 result=modules["configurations"]["run_remote"](Path(remote),digest,modules)
 print("SCOUTOPS_RESULT="+json.dumps(result),flush=True)
finally:
 path=Path(remote)
 if path.is_file() and not path.is_symlink() and hashlib.sha256(path.read_bytes()).hexdigest()==digest:path.unlink()
'''
            si,so,se=ssh.exec_command(deploy["PANEL_PYTHON"]+" -B -",timeout=None);si.write(code);si.channel.shutdown_write()
            out=so.read().decode();err=se.read().decode();ec=so.channel.recv_exit_status()
            print(out,flush=True)
            lines=[line for line in out.splitlines() if line.startswith("SCOUTOPS_RESULT=")]
            if ec or len(lines)!=1:
                print(err[-4000:],file=__import__("sys").stderr)
                raise RuntimeError("ai_configurations_release_interrupted_inspect_phase_no_blind_retry")
            return json.loads(lines[0].split("=",1)[1])
