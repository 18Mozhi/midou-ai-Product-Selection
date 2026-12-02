"""Explicit AI-settings-only release; never migrates, purges or claims full release health."""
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
from datetime import datetime, timezone

BASE = "1b622274a6871d9d1ac3986223359b539a82aa76"
FEATURE = "1e2d24846dfce92891bff1484a1ae55c3fe766d1"
FEATURE_PARENT = "2212929cf671c1bf1435e7e37360a71813b2e5a8"
ROOT = "/www/wwwroot/ai选品"
NODE = "/www/server/nodejs/v20.19.6/bin/node"
SOURCES = (
    "apps/api/src/ai-provider-routes.ts", "apps/api/src/bootstrap/register-platform-domain.ts",
    "apps/worker/src/configured-ai-provider.ts", "apps/worker/src/ai-analysis-worker.ts",
    "apps/worker/src/automatic-selection-evaluation-worker.ts",
    "apps/worker/src/competitor-title-classification.ts",
    "apps/worker/src/intelligence-product-association.ts", "apps/worker/src/supply-title-classification.ts",
    "apps/worker/src/trend-projection-worker.ts", "apps/worker/src/index.ts",
    "packages/credentials/src/index.ts", "packages/credentials/src/ai-provider-settings.ts",
    "packages/credentials/src/ai-provider-transport.ts",
)
NODE_FILES = frozenset(p.replace("/src/", "/dist/")[:-3] + extension
                       for p in SOURCES for extension in ([".js", ".d.ts"] if p.startswith("packages/") else [".js"])) | {"apps/worker/dist/collection-task-state-machine.js"}
NEW_NODE_FILES = frozenset({"apps/api/dist/ai-provider-routes.js", "apps/worker/dist/configured-ai-provider.js", "packages/credentials/dist/ai-provider-settings.js", "packages/credentials/dist/ai-provider-settings.d.ts", "packages/credentials/dist/ai-provider-transport.js", "packages/credentials/dist/ai-provider-transport.d.ts"})
ADMISSION_IMPORTS = b'import { configuredAiStore } from "./configured-ai-provider.js";\nimport { resolveAiEndpoint } from "@scoutops/credentials";\n'
sha = lambda b: hashlib.sha256(b).hexdigest()


def guard_model_health(snapshot, now=None):
    now = now or datetime.now(timezone.utc)
    stamp = datetime.fromisoformat(snapshot["observed_at"].replace("Z", "+00:00"))
    if (not 0 <= (now-stamp).total_seconds() <= 20 or snapshot.get("status") != "running"
            or snapshot.get("backpressure") is not False or snapshot.get("suspected_stuck_runs") != 0
            or snapshot.get("snapshot_publish_failed_total") != 0 or not isinstance(snapshot.get("queues"), list)):
        raise RuntimeError("admin_ai_unrelated_runtime_degradation")
    failed = snapshot.get("failed_last_minute")
    names = [q.get("name") for q in snapshot["queues"]]
    if type(failed) is not int or failed < 0 or not names or len(set(names)) != len(names) or "trend_projection" not in names:
        raise RuntimeError("admin_ai_scheduler_counts_invalid")
    model_failure = False
    for queue in snapshot["queues"]:
        if queue.get("circuit_state") == "open":
            raise RuntimeError("admin_ai_queue_circuit_open")
        stamp = queue.get("last_failed_at")
        if not stamp:
            continue
        age = (now-datetime.fromisoformat(stamp.replace("Z", "+00:00"))).total_seconds()
        if age < 0:
            raise RuntimeError("admin_ai_future_failure")
        if age <= 60:
            if (queue.get("name"), queue.get("last_result_error_code")) != ("trend_projection", "intelligence_model_unavailable"):
                raise RuntimeError("admin_ai_unrelated_recent_failure")
            model_failure = True
    if snapshot.get("failed_last_minute", 0) and not model_failure:
        raise RuntimeError("admin_ai_unexplained_recent_failure")
    return True


def backend_inventory(root):
    backend = root / "backend"
    if backend.resolve(strict=True) != backend:
        raise RuntimeError("admin_ai_backend_path_invalid")
    result = {}
    for base, dirs, names in os.walk(backend, followlinks=False):
        base = Path(base)
        if base == backend and "node_modules" in dirs:
            dirs.remove("node_modules")
        for name in dirs:
            p = base / name
            if p.is_symlink() or p.resolve(strict=True) != p:
                raise RuntimeError("admin_ai_backend_link")
        for name in names:
            p = base / name
            if not p.is_file() or p.is_symlink() or p.stat().st_nlink != 1 or p.stat().st_size > 8*1024*1024:
                raise RuntimeError("admin_ai_backend_file_invalid")
            result[p.relative_to(backend).as_posix()] = sha(p.read_bytes())
    return result


def validate_package(package):
    if (not isinstance(package, dict) or set(package) != {"protocol", "build_sha", "runtime_base", "files", "backend_before", "frontend", "frontend_sha256", "frontend_before_sha256", "source_proof"}
            or package["protocol"] != "admin-ai-independent-v1" or package["runtime_base"] != BASE
            or not re.fullmatch(r"[a-f0-9]{40}", str(package["build_sha"]))
            or set(package["files"]) != NODE_FILES or not isinstance(package["backend_before"], dict)
            or not 100 < len(package["backend_before"]) < 12000):
        raise RuntimeError("admin_ai_package_scope_invalid")
    proof=package["source_proof"]
    if (not re.fullmatch(r"[a-f0-9]{64}", str(package["frontend_before_sha256"]))
            or set(proof)!={"ai_feature","node_sources","frontend_mode","model_admission"}
            or proof["ai_feature"]!=FEATURE or proof["node_sources"]!=list(SOURCES)
            or proof["frontend_mode"]!="Vue island preserving current deployed SPA"):
        raise RuntimeError("admin_ai_source_proof_invalid")
    model=proof["model_admission"]
    if (set(model)!={"before_function","after_function","outside_sha256"}
            or not re.fullmatch(r"[a-f0-9]{64}",str(model["outside_sha256"]))
            or any(not isinstance(model[k],str) or len(model[k])>16384 or not model[k].startswith("function productionModelAdmission() {") for k in ("before_function","after_function"))):
        raise RuntimeError("admin_ai_admission_proof_invalid")
    for name, record in package["files"].items():
        if set(record) != {"before", "after", "content"} or record["before"] != package["backend_before"].get(name):
            raise RuntimeError("admin_ai_module_binding_invalid")
        if name in NEW_NODE_FILES and record["before"] is not None:
            raise RuntimeError("admin_ai_prior_install_detected_no_retry")
        if name not in NEW_NODE_FILES and not re.fullmatch(r"[a-f0-9]{64}", str(record["before"])):
            raise RuntimeError("admin_ai_existing_module_not_proven")
        body = base64.b64decode(record["content"], validate=True)
        if not 0 < len(body) <= 131072 or sha(body) != record["after"]:
            raise RuntimeError("admin_ai_module_digest_invalid")
    front = base64.b64decode(package["frontend"], validate=True)
    if not 0 < len(front) < 16*1024*1024 or sha(front) != package["frontend_sha256"]:
        raise RuntimeError("admin_ai_frontend_digest_invalid")
    for name, digest in package["backend_before"].items():
        if (not isinstance(name, str) or name.startswith("/") or ".." in name.split("/") or "\\" in name
                or not re.fullmatch(r"[a-f0-9]{64}", str(digest))):
            raise RuntimeError("admin_ai_baseline_path_invalid")
    return package


def prepare_admin_ai(root, package, read_file):
    validate_package(package)
    if backend_inventory(root) != package["backend_before"]:
        raise RuntimeError("admin_ai_baseline_backend_changed")
    replacements = {}
    for name, record in package["files"].items():
        p = root / "backend" / name
        if p.parent.resolve(strict=True) != p.parent:
            raise RuntimeError("admin_ai_module_parent_invalid")
        if record["before"] is None:
            if p.exists() or p.is_symlink():
                raise RuntimeError("admin_ai_new_module_collision")
        elif sha(read_file(p, 131072)) != record["before"]:
            raise RuntimeError("admin_ai_module_changed")
        if name=="apps/worker/dist/collection-task-state-machine.js":
            original=read_file(p,131072); proof=package["source_proof"]["model_admission"]
            before=proof["before_function"].encode(); after=proof["after_function"].encode()
            if original.count(before)!=1 or sha(original.replace(before,b"",1))!=proof["outside_sha256"] or ADMISSION_IMPORTS+original.replace(before,after,1)!=base64.b64decode(record["content"]):
                raise RuntimeError("admin_ai_admission_unrelated_bytes_changed")
        replacements[p] = (base64.b64decode(record["content"]), record["before"], record["after"])
    return replacements, {}


def control_health(root, expected, index=None, assets=None, scheduler=None):
    import urllib.request
    import urllib.error
    base = "https://midouai.medouai.com"
    def get(path):
        return urllib.request.urlopen(base + path, timeout=12)
    for name, field, wanted in (("version", "build_sha", expected), ("ready", "status", "ready")):
        with get("/api/v1/health/" + name) as response:
            if json.load(response)["data"].get(field) != wanted:
                raise RuntimeError("admin_ai_control_health_invalid")
    with get("/api/v1/health/available") as response:
        availability = json.load(response)["data"]
    if availability.get("services") != {"api": "available", "worker": "available"} or availability.get("status") not in ("available", "degraded"):
        raise RuntimeError("admin_ai_services_not_available")
    guard_model_health(json.loads((root/"runtime/worker-scheduler.json").read_bytes()))
    if index is not None:
        query = "?ai_ui=" + sha(index)[:20]
        with get("/platform-admin/credentials" + query) as response:
            if response.read() != index:
                raise RuntimeError("admin_ai_public_index_mismatch")
        for name, content in (assets or {}).items():
            with get("/" + name + query) as response:
                if response.read() != content:
                    raise RuntimeError("admin_ai_public_asset_mismatch")
    return availability


def build_frontend(repo, current_index, existing_assets):
    if (current_index.count(b"</head>") != 1 or current_index.count(b"</body>") != 1
            or b"scoutops-admin-ai-root" in current_index):
        raise RuntimeError("admin_ai_frontend_baseline_invalid_or_already_installed")
    subprocess.run(["node", str(repo/"node_modules/vite/bin/vite.js"), "build", "--config", str(repo/"scripts/ai-settings-independent.vite.config.ts")], cwd=repo, check=True)
    dist = repo/"apps/web/dist-ai-settings"
    page = (dist/"index.html").read_bytes()
    page_name = "assets/admin-ai-settings-"+sha(page)[:8]+".html"
    scripts = re.findall(rb'<script[^>]*type="module"[^>]*>.*?</script>', page, re.S)
    styles = re.findall(rb'<link[^>]*rel="stylesheet"[^>]*>', page)
    if len(scripts)!=1 or not styles:
        raise RuntimeError("admin_ai_frontend_entry_invalid")
    launch = b'<div id="scoutops-admin-ai-root" data-mode="launcher" data-page-href="/'+page_name.encode()+b'"></div>'
    index = current_index.replace(b"</head>", b"".join(styles)+b"</head>").replace(b"</body>",launch+b"".join(scripts)+b"</body>")
    files = dict(existing_assets)
    for p in sorted((dist/"assets").rglob("*")):
        if p.is_file():
            name = p.relative_to(dist).as_posix()
            if name in files and files[name] != p.read_bytes():
                raise RuntimeError("admin_ai_asset_collision")
            files[name] = p.read_bytes()
    files[page_name] = page; files["index.html"] = index
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w:gz") as tar:
        for name, body in sorted(files.items()):
            member = tarfile.TarInfo(name); member.size=len(body); member.mode=0o644
            tar.addfile(member,io.BytesIO(body))
    return output.getvalue()


def create_package(repo, source, before, current_index, existing_assets, admission_original):
    for file in SOURCES:
        reference = source if file == "packages/credentials/src/ai-provider-transport.ts" else FEATURE
        if subprocess.check_output(["git", "show", reference+":"+file], cwd=repo) != (repo/file).read_bytes():
            raise RuntimeError("admin_ai_feature_source_changed")
    for file in SOURCES:
        if file != "apps/worker/src/index.ts" and subprocess.run(["git", "cat-file", "-e", BASE+":"+file], cwd=repo, capture_output=True).returncode == 0:
            old = subprocess.check_output(["git", "show", BASE+":"+file], cwd=repo)
            parent = subprocess.check_output(["git", "show", FEATURE_PARENT+":"+file], cwd=repo)
            if old != parent:
                raise RuntimeError("admin_ai_unrelated_source_delta")
    if before.get("apps/worker/dist/queue-scheduler.js") != sha((repo/"apps/worker/dist/queue-scheduler.js").read_bytes()):
        raise RuntimeError("admin_ai_existing_maintenance_guard_missing")
    if sha(admission_original)!=before.get("apps/worker/dist/collection-task-state-machine.js"):
        raise RuntimeError("admin_ai_admission_baseline_changed")
    raw=subprocess.check_output(["node","scripts/build-admin-ai-model-admission-overlay.mjs"],cwd=repo,input=json.dumps({"original":base64.b64encode(admission_original).decode()}).encode())
    overlay=json.loads(raw)
    files = {}
    for file in NODE_FILES:
        body = base64.b64decode(overlay["content"]) if file=="apps/worker/dist/collection-task-state-machine.js" else (repo/file).read_bytes()
        files[file] = {"before": before.get(file), "after": sha(body), "content": base64.b64encode(body).decode()}
    front = build_frontend(repo, current_index, existing_assets)
    return validate_package({"protocol":"admin-ai-independent-v1", "build_sha":source, "runtime_base":BASE, "files":files, "backend_before":before, "frontend":base64.b64encode(front).decode(), "frontend_sha256":sha(front), "frontend_before_sha256":sha(current_index), "source_proof":{"ai_feature":FEATURE,"node_sources":list(SOURCES),"frontend_mode":"Vue island preserving current deployed SPA","model_admission":overlay["proof"]}})


def python_identity(root):
    result=[]
    for proc in Path("/proc").iterdir():
        if not proc.name.isdecimal():
            continue
        try:
            cwd=Path(os.readlink(proc/"cwd"))
            args=(proc/"cmdline").read_bytes().split(b"\0")
            if (cwd==root/"python" or root/"python" in cwd.parents) and b"scoutops_crawler" in args:
                result.append({"pid":int(proc.name),"start_ticks":int((proc/"stat").read_text().rsplit(")",1)[1].split()[19])})
        except (FileNotFoundError, ProcessLookupError):
            continue
    if len(result)!=1:
        raise RuntimeError("admin_ai_python_identity_unverified")
    return result


def run_remote(upload, digest, trend, drain_ns, static):
    import sys
    import urllib.request
    import urllib.error
    root = Path(ROOT)
    if upload.parent != root/"runtime/tmp" or upload.is_symlink() or upload.stat().st_size > 32*1024*1024 or sha(upload.read_bytes()) != digest:
        raise RuntimeError("admin_ai_upload_invalid")
    package = validate_package(json.loads(upload.read_bytes()))
    if sha((root/"frontend/index.html").read_bytes()) != package["frontend_before_sha256"]:
        raise RuntimeError("admin_ai_frontend_changed")
    static["read_bundle"](base64.b64decode(package["frontend"]))
    expected = dict(package["backend_before"])
    expected.update({name:record["after"] for name,record in package["files"].items()})
    trend["prepare_admin_ai"] = prepare_admin_ai
    control_health(root, BASE)
    python_before=python_identity(root)
    drain = drain_ns["BaselineClaimDrain"](root, NODE)
    success = False
    try:
        print("SCOUTOPS_AI_PHASE="+json.dumps({"phase":"pause_requested","owner":drain.owner}), flush=True)
        drain.pause(); drain.drain(); drain.verify_final()
        print("SCOUTOPS_AI_PHASE="+json.dumps({"phase":"four_zero_gate_verified","samples":drain.samples}), flush=True)
        node_receipt = trend["install"](ROOT, BASE, "", package["build_sha"], "", "", admin_ai=package)
        if python_identity(root)!=python_before:
            raise RuntimeError("admin_ai_python_identity_changed")
        print("SCOUTOPS_AI_PHASE="+json.dumps({"phase":"node_installed","node":node_receipt}), flush=True)
        if backend_inventory(root) != expected:
            raise RuntimeError("admin_ai_post_install_backend_changed")
        try:
            urllib.request.urlopen("https://midouai.medouai.com/api/v1/platform/ai-provider-settings",timeout=10).close()
        except urllib.error.HTTPError as error:
            if error.code != 401:
                raise RuntimeError("admin_ai_route_not_registered") from None
        else:
            raise RuntimeError("admin_ai_route_missing_auth")
        drain.resume_owned()
        drain.verify_active(BASE)
        front = root/"runtime/tmp"/("admin-ai-front-"+package["build_sha"]+".tar.gz")
        fd = os.open(front, os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd,"wb") as stream:
            stream.write(base64.b64decode(package["frontend"])); stream.flush(); os.fsync(stream.fileno())
        try:
            import public
            def check(expected_build, index=None, assets=None, scheduler=None):
                if backend_inventory(root) != expected:
                    raise RuntimeError("admin_ai_backend_drift_before_frontend")
                return control_health(root, expected_build, index, assets, scheduler)
            frontend_receipt = static["install"](root, front, package["frontend_sha256"], package["build_sha"], BASE, public, check, required_node={name:r["after"] for name,r in package["files"].items()})
        finally:
            front.unlink()
        print("SCOUTOPS_AI_PHASE="+json.dumps({"phase":"frontend_installed","frontend":frontend_receipt}), flush=True)
        drain.resume_owned()
        try:
            drain.verify_active(BASE)
        except Exception:
            drain.pause()
            raise
        availability = control_health(root, BASE)
        if python_identity(root)!=python_before or backend_inventory(root)!=expected:
            raise RuntimeError("admin_ai_final_identity_or_module_drift")
        receipt = {"status":True,"scope":"admin_ai_only","source_sha":package["build_sha"],"runtime_base":BASE,"node":node_receipt,"frontend":frontend_receipt,"availability":availability,"claim_drain_samples":drain.samples,"no_migration_or_task_purge":True,"AI_inference_verified":False,"python_identity_unchanged":python_before}
        target = root/"runtime/verification"/("admin-ai-release-"+package["build_sha"]+".json")
        fd = os.open(target, os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd,"w") as stream:
            json.dump(receipt,stream); stream.flush(); os.fsync(stream.fileno())
        success = True
        return receipt
    finally:
        if not success:
            print("SCOUTOPS_AI_PHASE="+json.dumps({"phase":"interrupted","module_phase":trend.get("MODULE_PHASE"),"owner":drain.owner,"pause_attempted":drain.pause_attempted}), flush=True)
        if not success and trend.get("MODULE_PHASE") in (None, "not_installed"):
            drain.resume_owned()
        # On any uncertain post-install outcome keep our exact owned pause, never guess recovery.


def remote_source(contents, remote, digest, resume=False):
    prefix = "contents=" + repr(contents) + "\nremote_path=" + repr(remote) + "\nupload_sha=" + repr(digest) + "\n"
    prefix += "entry=" + repr("finish_remote" if resume else "run_remote") + "\n"
    return prefix + '''from pathlib import Path
import hashlib
modules={}
try:
    for name,body in contents.items():
        ns={"__name__":"admin_ai_"+name}
        exec(compile(body,name,"exec"),ns)
        modules[name]=ns
    result=modules["ai"][entry](modules["ai"]["Path"](remote_path),upload_sha,modules["trend"],modules["drain"],modules["static"])
    print("SCOUTOPS_RESULT="+modules["ai"]["json"].dumps(result))
finally:
    p=Path(remote_path)
    if p.is_file() and not p.is_symlink() and hashlib.sha256(p.read_bytes()).hexdigest()==upload_sha:
        p.unlink()
'''


def publish(repo, deploy, ssh_connection, transfer):
    if subprocess.check_output(["git","status","--porcelain"],cwd=repo).strip():
        raise RuntimeError("admin_ai_source_not_clean")
    deploy["verify_local_source_preflight"](repo)
    subprocess.run([__import__("sys").executable, "-B", "-m", "unittest", "discover", "-s", "tests/unit", "-p", "test_admin_ai_independent_release.py"], cwd=repo, check=True)
    identity = deploy["release_source_identity"](repo)
    for project in ("packages/credentials/tsconfig.json", "apps/api/tsconfig.json", "apps/worker/tsconfig.json"):
        subprocess.run([deploy["local_node_executable"](),str(repo/"node_modules/typescript/bin/tsc"),"-p",project],cwd=repo,check=True)
    if (subprocess.check_output(["git","status","--porcelain"],cwd=repo).strip()
            or subprocess.check_output(["git","rev-parse","HEAD"],cwd=repo).decode().strip()!=identity["local_sha"]):
        raise RuntimeError("admin_ai_source_changed_during_build")
    scripts = repo/"scripts"
    coordinator = __import__("runpy").run_path(str(scripts/"deploy-account-baota.py"))
    if (deploy["HOST"]!="192.168.1.220" or deploy["PROJECT_ROOT"]!=ROOT or deploy["CREDENTIAL_TARGET"]!="ssh@192.168.1.220:22/root"):
        raise RuntimeError("admin_ai_fixed_host_required")
    pinned="SHA256:omYsp4YswjE74Wcjse5JEUnK/anwwi5rVZc0J4WV2m4"
    hostkeys=deploy["paramiko"].HostKeys(str(Path.home()/".ssh/known_hosts")).lookup(deploy["HOST"])
    fingerprint=lambda key:"SHA256:"+base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=")
    if not hostkeys or not any(fingerprint(key)==pinned for key in hostkeys.values()):
        raise RuntimeError("admin_ai_known_host_fingerprint_changed")
    with ssh_connection(deploy) as ssh:
        if fingerprint(ssh.get_transport().get_remote_server_key())!=pinned:
            raise RuntimeError("admin_ai_connected_fingerprint_changed")
        current = deploy["remote_python"](ssh,coordinator["TASK_CLEANUP_FILE_PROBE"],timeout=60)
        source = deploy["remote_python"](ssh,deploy["production_identity_source"](),timeout=25)
        if source["build_sha"] != BASE:
            raise RuntimeError("admin_ai_runtime_base_changed")
        deploy["verify_production_sha_history"](repo,BASE,identity["local_sha"])
        with ssh.open_sftp() as sf:
            import stat
            if sf.normalize(ROOT+"/frontend")!=ROOT+"/frontend" or not stat.S_ISREG(sf.lstat(ROOT+"/frontend/index.html").st_mode):
                raise RuntimeError("admin_ai_frontend_source_unsafe")
            with sf.open(ROOT+"/frontend/index.html","rb") as stream:
                current_index = stream.read(262145)
            if len(current_index)>262144:
                raise RuntimeError("admin_ai_frontend_index_too_large")
            with sf.open(ROOT+"/backend/apps/worker/dist/collection-task-state-machine.js","rb") as stream:
                admission_original=stream.read(131073)
            if len(admission_original)>131072:
                raise RuntimeError("admin_ai_admission_source_too_large")
            existing_assets = {}
            for name in set(re.findall(rb'(?:src|href)="/(assets/[^"?]+)"',current_index)):
                key=name.decode("ascii")
                if not re.fullmatch(r"assets/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+",key):
                    raise RuntimeError("admin_ai_existing_frontend_asset_invalid")
                if not stat.S_ISREG(sf.lstat(ROOT+"/frontend/"+key).st_mode) or sf.normalize(ROOT+"/frontend/"+key)!=ROOT+"/frontend/"+key:
                    raise RuntimeError("admin_ai_frontend_asset_unsafe")
                with sf.open(ROOT+"/frontend/"+key,"rb") as stream:
                    body=stream.read(4*1024*1024+1)
                if len(body)>4*1024*1024:
                    raise RuntimeError("admin_ai_existing_frontend_asset_too_large")
                existing_assets[key]=body
        package = create_package(repo,identity["local_sha"],current["backend_files"],current_index,existing_assets,admission_original)
        # Build locally only; package content and fixed code select no other action.
        with tempfile.TemporaryDirectory(prefix="scoutops-admin-ai-publish-") as temporary:
            local = Path(temporary)/"admin-ai.json"; local.write_text(json.dumps(package),encoding="utf-8"); digest = sha(local.read_bytes())
            remote = ROOT+"/runtime/tmp/admin-ai-"+identity["local_sha"]+".json"
            transfer(ssh,local,remote)
            contents = {name:(scripts/file).read_text(encoding="utf-8") for name,file in {"trend":"baota-account-trend-release.py","drain":"baota-account-claim-drain.py","static":"baota-account-static-release.py","ai":"baota-admin-ai-release.py"}.items()}
            code = remote_source(contents,remote,digest)
            compile(code,"admin-ai-remote","exec")
            stdin,stdout,stderr = ssh.exec_command(deploy["PANEL_PYTHON"]+" -B -",timeout=None)
            stdin.write(code); stdin.channel.shutdown_write(); raw = stdout.read().decode(); exit_code = stdout.channel.recv_exit_status()
            lines = [line for line in raw.splitlines() if line.startswith("SCOUTOPS_RESULT=")]
            if exit_code or len(lines)!=1:
                for line in raw.splitlines():
                    if line.startswith("SCOUTOPS_AI_PHASE="):
                        print(line, flush=True)
                remote_error = stderr.read().decode()
                print(remote_error[-2500:], file=__import__("sys").stderr, flush=True)
                raise RuntimeError("admin_ai_release_failed_or_outcome_unknown_do_not_retry; remote_exit="+str(exit_code))
            return json.loads(lines[0].split("=",1)[1])


def validate_interruption(record):
    if (set(record) != {"source_sha", "owner", "backend_before", "frontend_before_sha256", "release_sha256", "node", "samples", "python_identity"}
            or not re.fullmatch(r"[a-f0-9]{40}", record["source_sha"])
            or not re.fullmatch(r"[a-f0-9-]{36}", record["owner"])
            or set(record["node"]["modules"]) != NODE_FILES
            or record["node"].get("admin_ai_source") != record["source_sha"]
            or record["node"].get("runtime_base_sha") != BASE
            or record["node"].get("status") is not True):
        raise RuntimeError("admin_ai_interruption_scope_invalid")
    expected=dict(record["backend_before"])
    for name, item in record["node"]["modules"].items():
        if (item["previous"] != expected.get(name)
                or not re.fullmatch(r"[a-f0-9]{64}", item["installed"])):
            raise RuntimeError("admin_ai_interruption_module_invalid")
        expected[name]=item["installed"]
    zero={"in_flight", "scheduler_leases", "profile_leases", "browser_leased", "business_leases", "worker_active", "intelligence_active"}
    if len(record["samples"])<5 or any(set(x["counts"]) != zero or any(type(v) is not int or v!=0 for v in x["counts"].values()) for x in record["samples"][-5:]):
        raise RuntimeError("admin_ai_interruption_drain_unproven")
    return expected


def node_command_matches(role, root, cwd, arguments):
    entry = "apps/api/dist/server.js" if role == "api" else "apps/worker/dist/index.js"
    return cwd == root/"backend" and any(x in (entry.encode(),str(root/"backend"/entry).encode()) for x in arguments)


def finish_remote(upload, digest, trend, drain_ns, static):
    import time
    import sys
    sys.path[:0] = ["/www/server/panel", "/www/server/panel/class"]
    import public
    root=Path(ROOT)
    if (upload.parent!=root/"runtime/tmp" or upload.is_symlink()
            or upload.stat().st_size>32*1024*1024 or sha(upload.read_bytes())!=digest):
        raise RuntimeError("admin_ai_finish_upload_invalid")
    data=json.loads(upload.read_bytes());record=data["interruption"]
    expected=validate_interruption(record)
    if (backend_inventory(root)!=expected
            or sha((root/"config/release.env").read_bytes())!=record["release_sha256"]
            or sha((root/"frontend/index.html").read_bytes())!=record["frontend_before_sha256"]):
        raise RuntimeError("admin_ai_finish_runtime_drift")
    python_before=python_identity(root)
    if python_before != record["python_identity"] or [x["pid"] for x in python_before] != record["node"]["node_after"]["python"]:
        raise RuntimeError("admin_ai_finish_python_changed")
    for role in ("api","worker"):
        proc=Path("/proc")/str(record["node"]["node_after"][role])
        if not node_command_matches(role, root, proc.joinpath("cwd").resolve(), proc.joinpath("cmdline").read_bytes().split(b"\0")):
            raise RuntimeError("admin_ai_finish_node_changed")
    drain=drain_ns["BaselineClaimDrain"](root,NODE);drain.owner=record["owner"];drain.pause_attempted=True
    status=drain.claim_action("status")
    if not status["paused"] or status["maintenanceId"]!=drain.owner:
        raise RuntimeError("admin_ai_finish_pause_owner_changed")
    # Re-establish four all-zero samples before resuming exactly this maintenance owner.
    drain.drain();drain.verify_final();drain.resume_owned();drain.verify_active(BASE)
    until=time.monotonic()+60
    while True:
        try:
            control_health(root,BASE);break
        except RuntimeError:
            if time.monotonic()>=until:raise
            time.sleep(2)
    body=base64.b64decode(data["frontend"],validate=True)
    static["read_bundle"](body)
    if sha(body)!=data["frontend_sha256"]:raise RuntimeError("admin_ai_finish_frontend_digest")
    front=root/"runtime/tmp"/("admin-ai-finish-front-"+record["source_sha"]+".tar.gz")
    fd=os.open(front,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,"wb") as stream:stream.write(body);stream.flush();os.fsync(stream.fileno())
    try:
        def check(expected_build,index=None,assets=None,scheduler=None):
            if backend_inventory(root)!=expected:raise RuntimeError("admin_ai_finish_backend_drift")
            return control_health(root,expected_build,index,assets,scheduler)
        result=static["install"](root,front,sha(body),record["source_sha"],BASE,public,check,
            required_node={n:x["installed"] for n,x in record["node"]["modules"].items()})
    finally:front.unlink()
    if python_identity(root)!=python_before:raise RuntimeError("admin_ai_finish_python_changed")
    receipt={"status":True,"scope":"admin_ai_only","source_sha":record["source_sha"],"runtime_base":BASE,
        "frontend":result,"node":record["node"],"availability":control_health(root,BASE),
        "claim_drain_samples":drain.samples,"resumed_exact_owner":drain.owner,
        "python_identity_unchanged":python_before,"no_additional_restart":True,
        "no_migration_or_task_purge":True,"AI_inference_verified":False}
    target=root/"runtime/verification"/("admin-ai-release-"+record["source_sha"]+".json")
    fd=os.open(target,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,"w") as stream:json.dump(receipt,stream);stream.flush();os.fsync(stream.fileno())
    return receipt


def resume_publish(repo, receipt_path, deploy, ssh_connection, transfer):
    record=json.loads(receipt_path.read_text(encoding="utf-8-sig"));validate_interruption(record)
    if subprocess.check_output(["git","status","--porcelain"],cwd=repo).strip():raise RuntimeError("admin_ai_source_not_clean")
    deploy["verify_local_source_preflight"](repo);runner=deploy["release_source_identity"](repo)
    # No backend build/write/restart. The interrupted source's UI must match the current clean source byte for byte.
    for name in ("scripts/ai-settings-independent.vite.config.ts","apps/web/ai-settings-independent/index.html",
                 "apps/web/src/admin-ai-independent.ts","apps/web/src/components/AdminAiPortal.vue","apps/web/src/components/AiProviderSettings.vue"):
        if subprocess.check_output(["git","show",record["source_sha"]+":"+name],cwd=repo)!=(repo/name).read_bytes():raise RuntimeError("admin_ai_finish_ui_source_changed")
    with ssh_connection(deploy) as ssh:
        key=ssh.get_transport().get_remote_server_key()
        if "SHA256:"+base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=")!="SHA256:omYsp4YswjE74Wcjse5JEUnK/anwwi5rVZc0J4WV2m4":raise RuntimeError("admin_ai_finish_host_changed")
        with ssh.open_sftp() as sf:
            with sf.open(ROOT+"/frontend/index.html","rb") as f:index=f.read(262145)
            if sha(index)!=record["frontend_before_sha256"]:raise RuntimeError("admin_ai_finish_frontend_changed")
            assets={}
            for name in set(re.findall(rb'(?:src|href)="/(assets/[^"?]+)"',index)):
                name=name.decode("ascii")
                if not re.fullmatch(r"assets/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+",name):raise RuntimeError("admin_ai_finish_asset_invalid")
                if sf.normalize(ROOT+"/frontend/"+name)!=ROOT+"/frontend/"+name:raise RuntimeError("admin_ai_finish_asset_link")
                with sf.open(ROOT+"/frontend/"+name,"rb") as f:assets[name]=f.read(4*1024*1024+1)
        body=build_frontend(repo,index,assets)
        package={"interruption":record,"frontend":base64.b64encode(body).decode(),"frontend_sha256":sha(body),"runner_source_sha":runner["local_sha"]}
        with tempfile.TemporaryDirectory(prefix="scoutops-admin-ai-finish-") as temporary:
            path=Path(temporary)/"finish.json";path.write_text(json.dumps(package),encoding="utf-8");digest=sha(path.read_bytes())
            remote=ROOT+"/runtime/tmp/admin-ai-finish-"+runner["local_sha"]+".json";transfer(ssh,path,remote)
            scripts=repo/"scripts";contents={name:(scripts/file).read_text(encoding="utf-8") for name,file in {"trend":"baota-account-trend-release.py","drain":"baota-account-claim-drain.py","static":"baota-account-static-release.py","ai":"baota-admin-ai-release.py"}.items()}
            code=remote_source(contents,remote,digest,resume=True)
            si,so,se=ssh.exec_command(deploy["PANEL_PYTHON"]+" -B -",timeout=None);si.write(code);si.channel.shutdown_write()
            out=so.read().decode();error=se.read().decode();ec=so.channel.recv_exit_status()
            lines=[x for x in out.splitlines() if x.startswith("SCOUTOPS_RESULT=")]
            if ec or len(lines)!=1:
                print(error[-3000:],file=__import__("sys").stderr);raise RuntimeError("admin_ai_finish_failed_check_state_no_restart; remote_exit="+str(ec))
            return json.loads(lines[0].split("=",1)[1])
