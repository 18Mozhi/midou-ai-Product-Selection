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


def install_native(upload, digest, ai, static, plan):
    import sys
    sys.path[:0] = ["/www/server/panel", "/www/server/panel/class"]
    import public
    root = Path(ROOT)
    if upload.parent != root/"runtime/tmp" or upload.is_symlink() or not 0<upload.stat().st_size<=32*1024*1024 or sha(upload.read_bytes()) != digest:
        raise RuntimeError("native_ai_upload_invalid")
    data = json.loads(upload.read_bytes())
    if set(data) != {"frontend", "frontend_sha256", "source_sha", "index_before", "backend", "release_sha256", "baseline_assets"}:
        raise RuntimeError("native_ai_plan_invalid")
    receipt = json.loads((root/"runtime/verification"/("admin-ai-release-"+AI_SOURCE+".json")).read_bytes())
    if receipt.get("scope") != "admin_ai_only" or receipt.get("status") is not True:
        raise RuntimeError("native_ai_backend_receipt_invalid")
    for name, record in receipt["node"]["modules"].items():
        if data["backend"].get(name) != record["installed"]:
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
        package={"frontend":base64.b64encode(body).decode(),"frontend_sha256":sha(body),"source_sha":identity["local_sha"],"index_before":sha(index),"backend":inventory["backend"],"release_sha256":inventory["release"],"baseline_assets":baseline_assets}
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
