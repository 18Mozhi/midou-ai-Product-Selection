"""Native AI settings navigation, frontend only. No Node/Python restart or data operation."""
import base64
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile

ROOT = "/www/wwwroot/ai选品"
AI_SOURCE = "f3e7546450360d71c30dc5f883e05cdd9b95a4ed"
BASE = "1b622274a6871d9d1ac3986223359b539a82aa76"
sha = lambda b: hashlib.sha256(b).hexdigest()


def node_identity(root, ai):
    result=[]
    for proc in Path("/proc").iterdir():
        if not proc.name.isdecimal():continue
        try:
            cwd=proc.joinpath("cwd").resolve();args=proc.joinpath("cmdline").read_bytes().split(b"\0")
            for role in ("api","worker"):
                if ai["node_command_matches"](role,root,cwd,args):
                    result.append({"role":role,"pid":int(proc.name),"start_ticks":int(proc.joinpath("stat").read_text().rsplit(")",1)[1].split()[19])})
        except (FileNotFoundError,ProcessLookupError):continue
    if sorted(x["role"] for x in result)!=["api","worker"]:raise RuntimeError("native_ai_node_identity_unverified")
    return sorted(result,key=lambda x:x["role"])


UI_BACKEND_FILES = frozenset({"packages/credentials/dist/ai-provider-settings.js", "packages/credentials/dist/ai-provider-settings.d.ts", "apps/api/dist/ai-provider-routes.js"})


def verify_ui_backend_contract(installed, required):
    if set(required) != UI_BACKEND_FILES or any(not re.fullmatch(r"[a-f0-9]{64}",str(x)) for x in required.values()):
        raise RuntimeError("native_ai_backend_contract_manifest_invalid")
    if any(installed.get(name)!=digest for name,digest in required.items()):
        raise RuntimeError("native_ai_backend_contract_not_installed_publish_Node_first")


def install_native(upload, digest, ai, static, plan):
    import sys
    sys.path[:0] = ["/www/server/panel", "/www/server/panel/class"]
    import public
    root = Path(ROOT)
    if upload.parent != root/"runtime/tmp" or upload.is_symlink() or not 0<upload.stat().st_size<=32*1024*1024 or sha(upload.read_bytes()) != digest:
        raise RuntimeError("native_ai_upload_invalid")
    data = json.loads(upload.read_bytes())
    if set(data) != {"frontend", "frontend_sha256", "source_sha", "index_before", "backend", "release_sha256", "baseline_assets", "required_ai_modules"}:
        raise RuntimeError("native_ai_plan_invalid")
    verify_ui_backend_contract(data["backend"],data["required_ai_modules"])
    import urllib.request, urllib.error
    try: urllib.request.urlopen("https://midouai.medouai.com/api/v1/platform/ai-provider-settings/configurations",timeout=10)
    except urllib.error.HTTPError as error:
        if error.code!=401:raise RuntimeError("native_ai_new_API_not_loaded")
    else:raise RuntimeError("native_ai_new_API_auth_missing")
    receipt = json.loads((root/"runtime/verification"/("admin-ai-release-"+AI_SOURCE+".json")).read_bytes())
    if receipt.get("scope") != "admin_ai_only" or receipt.get("status") is not True:
        raise RuntimeError("native_ai_backend_receipt_invalid")
    for name, record in receipt["node"]["modules"].items():
        if data["backend"].get(name) != data["required_ai_modules"].get(name,record["installed"]):
            raise RuntimeError("native_ai_backend_overlay_changed")
    before_python = ai["python_identity"](root)
    before_node = node_identity(root,ai)
    def check(build, index=None, assets=None):
        if (ai["backend_inventory"](root) != data["backend"]
                or sha((root/"config/release.env").read_bytes()) != data["release_sha256"]
                or ai["python_identity"](root) != before_python
                or node_identity(root,ai) != before_node):
            raise RuntimeError("native_ai_protected_runtime_changed")
        return ai["control_health"](root, build, index, assets)
    check(BASE)
    if sha((root/"frontend/index.html").read_bytes()) != data["index_before"]:
        raise RuntimeError("native_ai_frontend_drift")
    for name, digest_before in data["baseline_assets"].items():
        p = root/"frontend"/name
        if p.resolve(strict=True)!=p or sha(p.read_bytes())!=digest_before:
            raise RuntimeError("native_ai_baseline_asset_drift")
    body=base64.b64decode(data["frontend"],validate=True)
    if sha(body)!=data["frontend_sha256"]:raise RuntimeError("native_ai_bundle_invalid")
    files,refs=static["read_bundle"](body)
    if b'scoutops-admin-ai-root' in files["index.html"] or any(not (n=="index.html" or n.startswith("assets/")) for n in files):
        raise RuntimeError("native_ai_bundle_scope_invalid")
    target=root/"runtime/tmp"/("admin-ai-native-front-"+data["source_sha"]+".tar.gz")
    import os
    fd=os.open(target,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,"wb") as f:f.write(body);f.flush();os.fsync(f.fileno())
    try:result=static["install"](root,target,sha(body),data["source_sha"],BASE,public,check)
    finally:target.unlink()
    return {"status":True,"scope":"admin_ai_native_frontend_only","source_sha":data["source_sha"],"frontend":result,
            "availability":check(BASE),"python_unchanged":before_python,"backend_unchanged":True,
            "node_identity_unchanged":before_node,"baseline_assets_verified":len(data["baseline_assets"]),
            "no_restart":True,"no_database_operation":True,"native_route":"/platform-admin/ai-settings"}


def publish(repo, deploy, ssh_connection, transfer):
    if subprocess.check_output(["git","status","--porcelain"],cwd=repo).strip():raise RuntimeError("native_ai_source_dirty")
    deploy["verify_local_source_preflight"](repo)
    identity=deploy["release_source_identity"](repo)
    # A frontend-only command may compile locally, but never changes backend files.
    for config in ("packages/credentials/tsconfig.json","apps/api/tsconfig.json"):
        subprocess.run([deploy["local_node_executable"](),str(repo/"node_modules/typescript/bin/tsc"),"-p",config],cwd=repo,check=True)
    required_ai_modules={name:sha((repo/name).read_bytes()) for name in UI_BACKEND_FILES}
    # First reproduce the current production graph, then add exactly the native AI surface.
    for args in (["--baseline"],[]):
        subprocess.run([deploy["local_node_executable"](),"scripts/build-admin-ai-native-frontend.mjs",*args],cwd=repo,check=True)
    dist=repo/"apps/web/dist-ai-native";baseline=repo/"apps/web/dist-ai-native-baseline"
    files={"index.html":(dist/"index.html").read_bytes()}
    files.update({"assets/"+p.name:p.read_bytes() for p in (dist/"assets").iterdir() if p.is_file()})
    bundle=io.BytesIO()
    with tarfile.open(fileobj=bundle,mode="w:gz") as tar:
        for name,body in sorted(files.items()):
            member=tarfile.TarInfo(name);member.size=len(body);member.mode=0o644;tar.addfile(member,io.BytesIO(body))
    body=bundle.getvalue()
    import runpy
    ai=runpy.run_path(str(repo/"scripts/baota-admin-ai-release.py"))
    with ssh_connection(deploy) as ssh:
        key=ssh.get_transport().get_remote_server_key()
        if "SHA256:"+base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=")!="SHA256:omYsp4YswjE74Wcjse5JEUnK/anwwi5rVZc0J4WV2m4":raise RuntimeError("native_ai_host_changed")
        with ssh.open_sftp() as sf:
            with sf.open(ROOT+"/frontend/index.html","rb") as f:index=f.read(262145)
            baseline_assets={}
            for p in (baseline/"assets").iterdir():
                if not p.is_file():continue
                name="assets/"+p.name
                with sf.open(ROOT+"/frontend/"+name,"rb") as f:actual=f.read(8*1024*1024+1)
                if actual!=p.read_bytes():raise RuntimeError("native_ai_live_graph_not_reproduced:"+p.name)
                baseline_assets[name]=sha(actual)
        probe="ns={}\nexec(compile("+repr((repo/"scripts/baota-admin-ai-release.py").read_text(encoding="utf-8"))+",'ai','exec'),ns)\nr=ns['Path'](ns['ROOT'])\nprint(ns['json'].dumps({'backend':ns['backend_inventory'](r),'release':ns['sha']((r/'config/release.env').read_bytes())}))"
        si,so,se=ssh.exec_command(deploy["PANEL_PYTHON"]+" -B -");si.write(probe);si.channel.shutdown_write();raw=so.read().decode();ec=so.channel.recv_exit_status()
        if ec:raise RuntimeError("native_ai_readonly_inventory_failed")
        inventory=json.loads(raw)
        verify_ui_backend_contract(inventory["backend"],required_ai_modules)
        package={"frontend":base64.b64encode(body).decode(),"frontend_sha256":sha(body),"source_sha":identity["local_sha"],"index_before":sha(index),"backend":inventory["backend"],"release_sha256":inventory["release"],"baseline_assets":baseline_assets,"required_ai_modules":required_ai_modules}
        with tempfile.TemporaryDirectory(prefix="scoutops-admin-ai-native-") as temp:
            local=Path(temp)/"native.json";local.write_text(json.dumps(package),encoding="utf-8");digest=sha(local.read_bytes());remote=ROOT+"/runtime/tmp/admin-ai-native-"+identity["local_sha"]+".json";transfer(ssh,local,remote)
            contents={name:(repo/"scripts"/file).read_text(encoding="utf-8") for name,file in {"ai":"baota-admin-ai-release.py","static":"baota-account-static-release.py","native":"baota-admin-ai-navigation.py"}.items()}
            code="contents="+repr(contents)+"\nremote="+repr(remote)+"\ndigest="+repr(digest)+"\n"+'''from pathlib import Path
import hashlib,json
try:
    modules={}
    for name,source in contents.items():
        ns={"__name__":"native_ai_"+name};exec(compile(source,name,"exec"),ns);modules[name]=ns
    result=modules["native"]["install_native"](Path(remote),digest,modules["ai"],modules["static"],None)
    print("SCOUTOPS_RESULT="+json.dumps(result))
finally:
    p=Path(remote)
    if p.is_file() and not p.is_symlink() and hashlib.sha256(p.read_bytes()).hexdigest()==digest:p.unlink()
'''
            si,so,se=ssh.exec_command(deploy["PANEL_PYTHON"]+" -B -",timeout=None);si.write(code);si.channel.shutdown_write();out=so.read().decode();err=se.read().decode();ec=so.channel.recv_exit_status()
            lines=[x for x in out.splitlines() if x.startswith("SCOUTOPS_RESULT=")]
            if ec or len(lines)!=1:
                print(err[-3000:],file=__import__("sys").stderr);raise RuntimeError("native_ai_release_failed_check_actual_index_before_retry")
            return json.loads(lines[0].split("=",1)[1])


ROUTE_BEFORE_SHA = "39a9aba6826a098cc4c54bf1f6758433af0dbb9638dc76b79f332a5888c7f303"
NATIVE_ROUTE_BLOCK = b"\nlocation = /platform-admin/ai-settings {\n    try_files /index.html =404;\n}\n"


def append_native_route(before):
    if sha(before) != ROUTE_BEFORE_SHA or b"/platform-admin/ai-settings" in before:
        raise RuntimeError("native_ai_routes_drift_or_already_installed")
    return before + NATIVE_ROUTE_BLOCK


def route_remote(ai, deploy_source):
    import fcntl
    import os
    import stat
    import time
    import urllib.request
    import urllib.error
    root=Path(ROOT);include=root/"config/nginx-spa-routes.conf"
    nginx="/www/server/nginx/sbin/nginx"
    site=Path("/www/server/panel/vhost/nginx/midouai.medouai.com.conf")
    lock=root/"config/account-release.lock"
    import sys
    sys.path[:0]=["/www/server/panel","/www/server/panel/class"]
    import public
    website=public.M("sites").where("id=?",(29,)).find()
    if website.get("name")!="midouai.medouai.com" or website.get("path")!=ROOT+"/frontend":
        raise RuntimeError("native_ai_route_wrong_site")
    for p in [root,root/"config",include,site,lock]:
        if p.resolve(strict=True)!=p or p.is_symlink():raise RuntimeError("native_ai_route_unsafe_path")
    fd=os.open(lock,os.O_RDWR|os.O_NOFOLLOW|os.O_NONBLOCK)
    ledger=[]
    def command(args):
        p=subprocess.run(args,capture_output=True,text=True,timeout=20)
        ledger.append({"command":args,"exit":p.returncode,"stdout":p.stdout,"stderr":p.stderr})
        if p.returncode:raise RuntimeError("native_ai_nginx_command_failed")
    def master():
        pid=int(Path("/www/server/nginx/logs/nginx.pid").read_text().strip())
        return {"pid":pid,"start_ticks":int((Path("/proc")/str(pid)/"stat").read_text().rsplit(")",1)[1].split()[19])}
    def http():
        try:response=urllib.request.urlopen("https://midouai.medouai.com/platform-admin/ai-settings",timeout=10)
        except urllib.error.HTTPError as error:response=error
        return {"status":response.code,"sha256":sha(response.read())}
    def replace(body,metadata):
        fd,name=tempfile.mkstemp(prefix=".native-ai-route-",dir=str(include.parent))
        try:
            with os.fdopen(fd,"wb") as f:f.write(body);f.flush();os.fchmod(f.fileno(),stat.S_IMODE(metadata.st_mode));os.fchown(f.fileno(),metadata.st_uid,metadata.st_gid);os.fsync(f.fileno())
            os.replace(name,include)
        finally:
            if os.path.exists(name):os.unlink(name)
    with os.fdopen(fd,"r+b") as handle:
        fcntl.flock(handle,fcntl.LOCK_EX|fcntl.LOCK_NB)
        metadata=include.stat()
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink!=1 or metadata.st_uid!=os.geteuid() or metadata.st_mode&0o022:raise RuntimeError("native_ai_route_untrusted_file")
        before=include.read_bytes();after=append_native_route(before)
        protected={"backend":ai["backend_inventory"](root),"node":node_identity(root,ai),"python":ai["python_identity"](root),"release":sha((root/"config/release.env").read_bytes()),"site":sha(site.read_bytes()),"index":sha((root/"frontend/index.html").read_bytes()),"master":master()}
        if protected["index"]!="72a7e65105c0ba04d4bbd787940064d4906e6618d0ebe553e1005604804e419d":raise RuntimeError("native_ai_route_frontend_version_changed")
        ai["control_health"](root,BASE);baseline=http()
        if baseline!={"status":404,"sha256":protected["index"]}:raise RuntimeError("native_ai_route_baseline_changed")
        command([nginx,"-t"])
        replace(after,metadata)
        try:command([nginx,"-t"])
        except Exception:
            replace(before,metadata)
            raise
        # Existing coordinator uses this exact BaoTa-managed binary and graceful signal.
        # Do not use public.ServiceReload: its error fallback may kill/restart Nginx.
        command([nginx,"-s","reload"])
        result=None
        for _ in range(20):
            result=http()
            if result=={"status":200,"sha256":protected["index"]}:break
            time.sleep(0.5)
        if result!={"status":200,"sha256":protected["index"]}:raise RuntimeError("native_ai_route_http_acceptance_failed_no_blind_reload")
        if (include.read_bytes()!=after or sha(site.read_bytes())!=protected["site"]
                or ai["backend_inventory"](root)!=protected["backend"] or node_identity(root,ai)!=protected["node"]
                or ai["python_identity"](root)!=protected["python"] or sha((root/"config/release.env").read_bytes())!=protected["release"]
                or master()!=protected["master"]):raise RuntimeError("native_ai_route_protected_runtime_changed")
        return {"status":True,"scope":"one_exact_AI_route_only","source_sha":deploy_source,"changed_file":str(include),"before_sha256":sha(before),"after_sha256":sha(after),"added_bytes":len(NATIVE_ROUTE_BLOCK),"all_old_bytes_preserved":after.startswith(before),"baseline":baseline,"modified":result,"nginx_master_unchanged":protected["master"],"node_unchanged":protected["node"],"python_unchanged":protected["python"],"site_config_unchanged":True,"commands":ledger,"availability":ai["control_health"](root,BASE)}


def publish_route(repo,deploy,ssh_connection):
    if subprocess.check_output(["git","status","--porcelain"],cwd=repo).strip():raise RuntimeError("native_ai_route_source_dirty")
    identity=deploy["release_source_identity"](repo)
    subprocess.run([__import__("sys").executable,"-B","-m","unittest","discover","-s","tests/unit","-p","test_admin_ai_native_navigation.py"],cwd=repo,check=True)
    contents={name:(repo/"scripts"/file).read_text(encoding="utf-8") for name,file in {"ai":"baota-admin-ai-release.py","native":"baota-admin-ai-navigation.py"}.items()}
    code="contents="+repr(contents)+"\nsource_sha="+repr(identity["local_sha"])+"\n"+'''import json
modules={}
for name,source in contents.items():
 ns={"__name__":"native_ai_route_"+name};exec(compile(source,name,"exec"),ns);modules[name]=ns
print("SCOUTOPS_RESULT="+json.dumps(modules["native"]["route_remote"](modules["ai"],source_sha)))
'''
    with ssh_connection(deploy) as ssh:
        key=ssh.get_transport().get_remote_server_key()
        if "SHA256:"+base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=")!="SHA256:omYsp4YswjE74Wcjse5JEUnK/anwwi5rVZc0J4WV2m4":raise RuntimeError("native_ai_route_host_changed")
        si,so,se=ssh.exec_command(deploy["PANEL_PYTHON"]+" -B -",timeout=None);si.write(code);si.channel.shutdown_write();out=so.read().decode();err=se.read().decode();ec=so.channel.recv_exit_status()
        lines=[x for x in out.splitlines() if x.startswith("SCOUTOPS_RESULT=")]
        if ec or len(lines)!=1:
            print(err[-3000:],file=__import__("sys").stderr);raise RuntimeError("native_ai_route_failed_inspect_sha_and_http_before_retry")
        return json.loads(lines[0].split("=",1)[1])
