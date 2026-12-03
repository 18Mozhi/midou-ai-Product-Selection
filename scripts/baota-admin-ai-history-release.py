"""Exact history/model UI plus approved trend-admission repair; Node only, no backups."""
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

ROOT = "/www/wwwroot/ai选品"
BASE = "1b622274a6871d9d1ac3986223359b539a82aa76"
FILES = frozenset({
    "packages/credentials/dist/ai-provider-settings.js",
    "packages/credentials/dist/ai-provider-settings.d.ts",
    "apps/api/dist/ai-provider-routes.js",
    "apps/worker/dist/trend-projection-persistence.js",
    "apps/worker/dist/automatic-sourcing-retry-policy.js",
})
TREND_BEFORE = {
    "apps/worker/dist/trend-projection-persistence.js": "d142d149546539f3ad308aba387c574d08cce80e91645e910e3cdc178b0507df",
    "apps/worker/dist/automatic-sourcing-retry-policy.js": "56e273ca4841b0788b1c06d2f631b828bf3396427060531b87fc4c3f1b68cdb9",
}
sha = lambda body: hashlib.sha256(body).hexdigest()


def guard_repair_baseline(snapshot, now=None):
    """One explicit pre-repair exception. Never used by post-install health checks."""
    now = now or datetime.now(timezone.utc)
    age = (now-datetime.fromisoformat(snapshot["observed_at"].replace("Z", "+00:00"))).total_seconds()
    if (not 0 <= age <= 20 or snapshot.get("status") != "running"
            or snapshot.get("backpressure") is not False
            or snapshot.get("suspected_stuck_runs") != 0
            or snapshot.get("snapshot_publish_failed_total") != 0):
        raise RuntimeError("ai_history_baseline_scheduler_unhealthy")
    queues = snapshot.get("queues", [])
    if len({q["name"] for q in queues}) != len(queues) or not queues:
        raise RuntimeError("ai_history_baseline_queues_invalid")
    matched = False
    for q in queues:
        failed = q.get("last_failed_at")
        failure_age = (now-datetime.fromisoformat(failed.replace("Z", "+00:00"))).total_seconds() if failed else None
        if failure_age is not None and failure_age < 0: raise RuntimeError("ai_history_future_failure")
        recent = failure_age is not None and failure_age <= 60
        if q.get("circuit_state") == "open" or recent:
            if (q.get("name") != "trend_projection"
                    or q.get("last_error") != "Unknown column 'o.organization_id' in 'field list'"):
                raise RuntimeError("ai_history_unapproved_baseline_failure")
            matched = True
    if not matched:
        raise RuntimeError("ai_history_repair_baseline_no_longer_matches")


def prepare(root, package, read_file, ai):
    if set(package["files"]) != FILES or ai["backend_inventory"](root) != package["backend_before"]:
        raise RuntimeError("ai_history_exact_module_scope_or_baseline_changed")
    old_receipt = json.loads((root/"runtime/verification/admin-ai-release-f3e7546450360d71c30dc5f883e05cdd9b95a4ed.json").read_bytes())
    for name, record in old_receipt["node"]["modules"].items():
        if package["backend_before"].get(name) != record["installed"]:
            raise RuntimeError("ai_history_original_AI_overlay_drift")
    replacements = {}
    for name, record in package["files"].items():
        path = root/"backend"/name
        before = package["backend_before"].get(name)
        if (before != record["before"] or not re.fullmatch(r"[a-f0-9]{64}", str(before))
                or name in TREND_BEFORE and before != TREND_BEFORE[name]
                or path.is_symlink() or path.parent.resolve(strict=True) != path.parent
                or sha(read_file(path, 131072)) != before):
            raise RuntimeError("ai_history_module_binding_invalid")
        body = base64.b64decode(record["content"], validate=True)
        if not 0 < len(body) <= 131072 or sha(body) != record["after"] or record["after"] == before:
            raise RuntimeError("ai_history_module_content_invalid")
        replacements[path] = (body, before, record["after"])
    return replacements, {}


def run_remote(upload, digest, modules):
    import sys
    import urllib.request
    import urllib.error
    sys.path[:0] = ["/www/server/panel", "/www/server/panel/class"]
    import public
    ai, trend, drain_ns, static = (modules[n] for n in ("ai", "trend", "drain", "static"))
    root = Path(ROOT)
    if (upload.parent != root/"runtime/tmp" or upload.is_symlink()
            or upload.stat().st_size > 32*1024*1024 or sha(upload.read_bytes()) != digest):
        raise RuntimeError("ai_history_upload_invalid")
    for path in (root, root/"config", root/"runtime/tmp", root/"frontend"):
        if not path.is_dir() or path.resolve(strict=True) != path:
            raise RuntimeError("ai_history_unsafe_runtime_directory")
    if any(path.stat().st_uid != os.geteuid() or path.stat().st_mode & 0o022 for path in (root,root/"config")):
        raise RuntimeError("ai_history_untrusted_runtime_owner")
    p = json.loads(upload.read_bytes())
    if not re.fullmatch(r"[a-f0-9]{40}", p["source_sha"]):
        raise RuntimeError("ai_history_source_invalid")
    if p["index_before"] != "72a7e65105c0ba04d4bbd787940064d4906e6618d0ebe553e1005604804e419d":
        raise RuntimeError("ai_history_original_native_frontend_changed")
    if (sha((root/"frontend/index.html").read_bytes()) != p["index_before"]
            or sha((root/"config/release.env").read_bytes()) != p["release_sha256"]):
        raise RuntimeError("ai_history_protected_runtime_drift")
    for name, expected in p["baseline_assets"].items():
        if not re.fullmatch(r"assets/[A-Za-z0-9_.-]+", name) or sha((root/"frontend"/name).read_bytes()) != expected:
            raise RuntimeError("ai_history_baseline_asset_drift")
    static["read_bundle"](base64.b64decode(p["frontend"], validate=True))
    prepare(root, p, lambda path, limit: path.read_bytes(), ai)
    guard_repair_baseline(json.loads((root/"runtime/worker-scheduler.json").read_bytes()))
    # Common install independently requires both API/Worker and MySQL/Redis ready.
    # Exact admin-writer wx lock: never copy, migrate, save or switch AI settings.
    settings = root/"config/ai-provider-settings.json"
    lock = Path(str(settings)+".lock")
    lock_id = None
    def config_identity():
        if settings.is_symlink(): raise RuntimeError("ai_history_settings_link_invalid")
        return sha(settings.read_bytes()) if settings.exists() else None
    saved = None
    expected = dict(p["backend_before"])
    expected.update({n: r["after"] for n,r in p["files"].items()})
    drain = drain_ns["BaselineClaimDrain"](root, ai["NODE"])
    trend["prepare_admin_ai"] = lambda root, package, read: prepare(root, package, read, ai)
    complete = False
    try:
        fd = os.open(lock, os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW, 0o600)
        lock_id = os.fstat(fd).st_ino
        os.close(fd)
        saved = config_identity()
        if saved is not None: raise RuntimeError("ai_history_settings_appeared_requires_new_readonly_acceptance")
        python_before = ai["python_identity"](root)
        print("SCOUTOPS_AI_PHASE="+json.dumps({"phase":"pause_requested", "owner":drain.owner}), flush=True)
        drain.pause(); drain.drain(); drain.verify_final()
        print("SCOUTOPS_AI_PHASE="+json.dumps({"phase":"four_zero_gate_verified", "samples":drain.samples}), flush=True)
        def before_repair_available(base):
            if base != "http://127.0.0.1:4101": raise RuntimeError("ai_history_repair_health_target_invalid")
            status = drain.claim_action("status")
            if not status["paused"] or status["maintenanceId"] != drain.owner:
                raise RuntimeError("ai_history_repair_pause_owner_changed")
            drain.verify_final()
            # Drain intentionally pauses the worker. Its maintenance backpressure is
            # checked by the drain's owned four-zero gate, not waived globally.
            try:
                response = urllib.request.urlopen(base+"/api/v1/health/available", timeout=4)
            except urllib.error.HTTPError as error:
                if error.code != 503: raise
                response = error
            with response: return json.load(response)["data"]
        node = trend["install"](ROOT, BASE, "", p["source_sha"], "", "", admin_ai=p,
            pre_repair_available=before_repair_available)
        print("SCOUTOPS_AI_PHASE="+json.dumps({"phase":"node_installed", "node":node}), flush=True)
        if ai["python_identity"](root) != python_before or ai["backend_inventory"](root) != expected or config_identity() != saved:
            raise RuntimeError("ai_history_post_node_protected_state_changed")
        try:
            urllib.request.urlopen("https://midouai.medouai.com/api/v1/platform/ai-provider-settings/history", timeout=10).close()
        except urllib.error.HTTPError as error:
            if error.code != 401: raise RuntimeError("ai_history_route_unregistered") from None
        else: raise RuntimeError("ai_history_route_not_authenticated")
        drain.resume_owned(); drain.verify_active(BASE)
        # After the repair only the original, unmodified strict health gate applies.
        until = time.monotonic()+75
        while True:
            try:
                ai["control_health"](root, BASE); break
            except Exception:
                if time.monotonic() >= until: raise
                time.sleep(2)
        front = root/"runtime/tmp"/("admin-ai-history-front-"+p["source_sha"]+".tar.gz")
        body = base64.b64decode(p["frontend"], validate=True)
        if sha(body) != p["frontend_sha256"]: raise RuntimeError("ai_history_frontend_digest_invalid")
        fd = os.open(front, os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as stream: stream.write(body); stream.flush(); os.fsync(stream.fileno())
        try:
            def check(build, index=None, assets=None, scheduler=None):
                if ai["backend_inventory"](root) != expected or config_identity() != saved:
                    raise RuntimeError("ai_history_post_node_drift")
                return ai["control_health"](root, build, index, assets, scheduler)
            frontend = static["install"](root, front, p["frontend_sha256"], p["source_sha"], BASE,
                public, check, required_node={n:r["after"] for n,r in p["files"].items()})
        finally:
            if not front.is_symlink() and sha(front.read_bytes()) == p["frontend_sha256"]: front.unlink()
        if ai["python_identity"](root) != python_before or config_identity() != saved:
            raise RuntimeError("ai_history_final_protected_state_changed")
        receipt = {"status":True, "source_sha":p["source_sha"], "scope":"AI history models tests plus trend admission repair",
            "node":node, "frontend":frontend, "availability":check(BASE), "claim_drain_samples":drain.samples,
            "settings_sha256_unchanged":saved, "python_identity_unchanged":python_before,
            "no_migration_or_task_purge":True, "AI_inference_verified":False}
        target = root/"runtime/verification"/("admin-ai-history-release-"+p["source_sha"]+".json")
        fd = os.open(target, os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd,"w") as stream: json.dump(receipt,stream); stream.flush(); os.fsync(stream.fileno())
        complete = True
        return receipt
    finally:
        if not complete:
            print("SCOUTOPS_AI_PHASE="+json.dumps({"phase":"interrupted", "module_phase":trend.get("MODULE_PHASE"), "owner":drain.owner}), flush=True)
            if trend.get("MODULE_PHASE") in (None,"not_installed"): drain.resume_owned()
        if lock_id is not None and lock.is_file() and not lock.is_symlink() and lock.stat().st_ino == lock_id: lock.unlink()


def publish(repo, deploy, ssh_connection, transfer):
    if subprocess.check_output(["git","status","--porcelain"],cwd=repo).strip(): raise RuntimeError("ai_history_source_dirty")
    deploy["verify_local_source_preflight"](repo)
    identity = deploy["release_source_identity"](repo)
    for config in ("packages/credentials/tsconfig.json","apps/api/tsconfig.json","apps/worker/tsconfig.json"):
        subprocess.run([deploy["local_node_executable"](), str(repo/"node_modules/typescript/bin/tsc"), "-p",config],cwd=repo,check=True)
    for args in (["--baseline"], []):
        subprocess.run([deploy["local_node_executable"](),"scripts/build-admin-ai-native-frontend.mjs",*args],cwd=repo,check=True)
    ai = runpy.run_path(str(repo/"scripts/baota-admin-ai-release.py"))
    contents = {n:(repo/"scripts"/f).read_text(encoding="utf-8") for n,f in {
        "ai":"baota-admin-ai-release.py", "history":"baota-admin-ai-history-release.py", "trend":"baota-account-trend-release.py",
        "drain":"baota-account-claim-drain.py", "static":"baota-account-static-release.py"}.items()}
    with ssh_connection(deploy) as ssh:
        key = ssh.get_transport().get_remote_server_key()
        if "SHA256:"+base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=") != "SHA256:omYsp4YswjE74Wcjse5JEUnK/anwwi5rVZc0J4WV2m4":
            raise RuntimeError("ai_history_host_changed")
        probe = "ns={}\nexec(compile("+repr(contents["ai"])+",'ai','exec'),ns)\nr=ns['Path'](ns['ROOT'])\nprint(ns['json'].dumps({'backend':ns['backend_inventory'](r),'release':ns['sha']((r/'config/release.env').read_bytes())}))"
        si,so,se = ssh.exec_command(deploy["PANEL_PYTHON"]+" -B -"); si.write(probe); si.channel.shutdown_write()
        raw=so.read().decode(); err=se.read().decode(); ec=so.channel.recv_exit_status()
        if ec: raise RuntimeError("ai_history_readonly_inventory_failed")
        inv=json.loads(raw)
        with ssh.open_sftp() as sf:
            with sf.open(ROOT+"/frontend/index.html","rb") as stream: index=stream.read(262145)
            baseline_assets={}
            for path in (repo/"apps/web/dist-ai-native-baseline/assets").iterdir():
                if not path.is_file(): continue
                name="assets/"+path.name
                with sf.open(ROOT+"/frontend/"+name,"rb") as stream: body=stream.read(8*1024*1024+1)
                if body != path.read_bytes(): raise RuntimeError("ai_history_old_frontend_graph_changed:"+name)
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
  ns={"__name__":"admin_ai_history_"+n};exec(compile(src,n,"exec"),ns);modules[n]=ns
 result=modules["history"]["run_remote"](Path(remote),digest,modules)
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
                raise RuntimeError("ai_history_release_interrupted_inspect_phase_no_blind_retry")
            return json.loads(lines[0].split("=",1)[1])
