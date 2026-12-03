"""Exact one-Worker lease-clock repair, via the existing BaoTa module installer."""
import base64
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile
import zlib

ROOT = "/www/wwwroot/ai选品"
BASE = "1b622274a6871d9d1ac3986223359b539a82aa76"
SOURCE_BASE = "33aed60a5a0a94a692ea23018934248ab2d754c2"
MODULE = "apps/worker/dist/opportunity-scoring-worker.js"
BEFORE = "b1602fef210c8a366acc86465f184adff41ffdb89cc7481633100cb278fe1aa7"
FINGERPRINT = "SHA256:omYsp4YswjE74Wcjse5JEUnK/anwwi5rVZc0J4WV2m4"
ALLOWED = frozenset({"apps/worker/src/opportunity-scoring-worker.ts", "tests/unit/opportunity-scoring-clock.test.mjs", "tests/unit/calculation-result-account-owner.test.mjs", "scripts/baota-score-clock-release.py", "scripts/deploy-account-baota.py", "tests/unit/test_score_clock_release.py", "tests/unit/platform-admin-clean-layout.test.mjs", "docs/runbooks/opportunity-score-lease-clock.md", "docs/feature-map.json"})
sha = lambda b: hashlib.sha256(b).hexdigest()


def validate_changes(changed):
    if "apps/worker/src/opportunity-scoring-worker.ts" not in changed or set(changed) - ALLOWED:
        raise RuntimeError("score_clock_source_scope_invalid")


def guard_admission(snapshot, health, now=None, paused_baseline=None):
    now = now or datetime.now(timezone.utc)
    def recent(stamp, seconds):
        try: age = (now - datetime.fromisoformat(stamp.replace("Z", "+00:00"))).total_seconds()
        except (TypeError, ValueError, AttributeError): return False
        return 0 <= age <= seconds
    paused = paused_baseline is not None
    if paused:
        initial, initial_health, stamp = paused_baseline
        guard_admission(initial, initial_health, datetime.fromisoformat(stamp))
        if (not recent(stamp, 180) or snapshot.get("active_runs") != 0
                or any(q.get("active_runs") != 0 for q in snapshot.get("queues", []))
                or any(snapshot.get(k) != initial.get(k) for k in ("failed_total", "timed_out_total", "snapshot_publish_failed_total"))):
            raise RuntimeError("score_clock_paused_boundary_invalid")
    if (health.get("status") not in ("available", "degraded") or health.get("services") != {"api": "available", "worker": "available"}
            or snapshot.get("status") != "running" or not recent(snapshot.get("observed_at"), 20)
            or (snapshot.get("backpressure") is not False and not paused) or snapshot.get("suspected_stuck_runs") != 0
            or snapshot.get("snapshot_publish_failed_total") != 0 or snapshot.get("failed_last_minute") != 0):
        raise RuntimeError("score_clock_unrelated_health_failure")
    queues = snapshot.get("queues")
    if not isinstance(queues, list) or not queues or len({q.get("name") for q in queues}) != len(queues):
        raise RuntimeError("score_clock_scheduler_invalid")
    explained = False
    for q in queues:
        if q.get("circuit_state") == "open" or recent(q.get("last_failed_at"), 60):
            raise RuntimeError("score_clock_unrelated_queue_failure")
        frozen_score = paused and q.get("name") == "opportunity_scoring" and any(
            old.get("name") == q.get("name") and all(old.get(k) == q.get(k) for k in ("last_result_error_code", "last_result_at"))
            for old in initial["queues"])
        if q.get("last_result_error_code") and (recent(q.get("last_result_at"), 60) or frozen_score):
            if (q.get("name"), q.get("last_result_error_code")) != ("opportunity_scoring", "opportunity_score_lease_lost"):
                raise RuntimeError("score_clock_unrelated_business_failure")
            explained = True
    if health["status"] == "degraded" and not explained:
        raise RuntimeError("score_clock_degradation_unexplained")
    return health


def guard_drained_restart(snapshot, health, now=None):
    now = now or datetime.now(timezone.utc)
    age = (now - datetime.fromisoformat(snapshot["observed_at"].replace("Z", "+00:00"))).total_seconds()
    if (not 0 <= age <= 20 or snapshot.get("status") != "running" or snapshot.get("active_runs") != 0
            or any(snapshot.get(k) != 0 for k in ("failed_total", "timed_out_total", "failed_last_minute", "suspected_stuck_runs", "snapshot_publish_failed_total"))
            or not snapshot.get("queues") or any(q.get("active_runs") != 0 or q.get("last_result_error_code") or q.get("last_failed_at") or q.get("circuit_state") != "closed" for q in snapshot["queues"])
            or health.get("services") != {"api": "available", "worker": "available"}
            or health.get("status") not in ("available", "degraded")
            or (health.get("status") == "degraded" and snapshot.get("backpressure") is not True)):
        raise RuntimeError("score_clock_restarted_boundary_invalid")


def prepare(root, package, read_file, ai):
    if set(package["files"]) != {MODULE} or ai["backend_inventory"](root) != package["backend_before"]:
        raise RuntimeError("score_clock_backend_manifest_drift")
    item = package["files"][MODULE]; path = root / "backend" / MODULE
    if item["before"] != BEFORE or package["backend_before"].get(MODULE) != BEFORE or path.is_symlink() or path.parent.resolve(strict=True) != path.parent or sha(read_file(path, 131072)) != BEFORE:
        raise RuntimeError("score_clock_original_module_drift")
    body = base64.b64decode(item["content"], validate=True)
    if not 0 < len(body) <= 131072 or sha(body) != item["after"] or item["after"] == BEFORE:
        raise RuntimeError("score_clock_payload_invalid")
    return {path: (body, BEFORE, item["after"])}, {}


def run_remote(upload, digest, modules):
    import os
    import urllib.request
    root = Path(ROOT)
    if upload.parent != root / "runtime/tmp" or upload.is_symlink() or not 0 < upload.stat().st_size <= 2 * 1024 * 1024 or sha(upload.read_bytes()) != digest:
        raise RuntimeError("score_clock_upload_invalid")
    package = json.loads(upload.read_bytes())
    if set(package) != {"source", "backend_before", "index_before", "release_before", "python_before", "files"} or not re.fullmatch(r"[a-f0-9]{40}", package["source"]):
        raise RuntimeError("score_clock_plan_invalid")
    ai, trend, drain_module = (modules[n] for n in ("ai", "trend", "drain"))
    if sha((root / "frontend/index.html").read_bytes()) != package["index_before"] or sha((root / "config/release.env").read_bytes()) != package["release_before"] or ai["python_identity"](root) != package["python_before"]:
        raise RuntimeError("score_clock_protected_runtime_drift")
    prepare(root, package, lambda p, limit: p.read_bytes(), ai)
    admitted = []
    drain = drain_module["BaselineClaimDrain"](root, ai["NODE"])
    def admission(base):
        with urllib.request.urlopen(base + "/api/v1/health/available", timeout=10) as r: health = json.load(r)["data"]
        if admitted:
            marker = root / "runtime/verification/collection-claims.pause"
            if not drain.pause_attempted or marker.is_symlink() or json.loads(marker.read_bytes()).get("maintenanceId") != drain.owner:
                raise RuntimeError("score_clock_paused_owner_changed")
            drain.verify_final()
        snapshot = json.loads((root / "runtime/worker-scheduler.json").read_bytes())
        result = guard_admission(snapshot, health, paused_baseline=admitted[0] if admitted else None)
        if not admitted: admitted.append((snapshot, health, datetime.now(timezone.utc).isoformat()))
        return result
    admission("https://midouai.medouai.com")
    # This is the existing installer's fixed-module extension slot (legacy name).
    # No AI config, adapter, model call or AI service operation is performed.
    trend["prepare_admin_ai"] = lambda r, p, reader: prepare(r, p, reader, ai)
    expected = dict(package["backend_before"]); expected[MODULE] = package["files"][MODULE]["after"]
    success = False
    try:
        drain.pause(); drain.drain(); drain.verify_final()
        print("SCORE_CLOCK_PHASE=" + json.dumps({"phase": "four_zero_gate_verified", "owner": drain.owner, "samples": drain.samples}), flush=True)
        node = trend["install"](ROOT, BASE, "", package["source"], "", "", admin_ai=package, pre_repair_available=admission)
        if ai["backend_inventory"](root) != expected or ai["python_identity"](root) != package["python_before"]:
            raise RuntimeError("score_clock_post_install_drift")
        drain.verify_active(BASE)
        # A held claim pause itself accumulates due-queue backpressure. Prove the
        # fresh, zero-error new Worker first; strict availability follows resume.
        drain.drain(); drain.verify_final()
        claim = drain.claim_action("status")
        if not claim["paused"] or claim["maintenanceId"] != drain.owner:
            raise RuntimeError("score_clock_post_restart_pause_changed")
        with urllib.request.urlopen("https://midouai.medouai.com/api/v1/health/available", timeout=10) as response:
            held_health = json.load(response)["data"]
        guard_drained_restart(json.loads((root / "runtime/worker-scheduler.json").read_bytes()), held_health)
        drain.resume_owned()
        import time
        for attempt in range(30):
            try:
                health = ai["control_health"](root, BASE)
                if health.get("status") == "available": break
            except RuntimeError: pass
            time.sleep(2)
        else: raise RuntimeError("score_clock_strict_post_health_failed")
        if sha((root / "frontend/index.html").read_bytes()) != package["index_before"] or sha((root / "config/release.env").read_bytes()) != package["release_before"]:
            raise RuntimeError("score_clock_protected_files_changed")
        receipt = {"status": True, "scope": "opportunity_scoring_clock_one_worker_module", "source_sha": package["source"], "runtime_base": BASE,
                   "module": MODULE, "before": BEFORE, "after": expected[MODULE], "node": node, "python_unchanged": package["python_before"],
                   "health": health, "drain_samples": drain.samples, "no_database_or_timezone_change": True, "no_concurrency_change": True, "no_dead_letter_replay": True}
        target = root / "runtime/verification" / ("score-clock-release-" + package["source"] + ".json")
        fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as stream: json.dump(receipt, stream); stream.flush(); os.fsync(stream.fileno())
        success = True
        return receipt
    finally:
        if not success and trend.get("MODULE_PHASE") in (None, "not_installed"):
            drain.resume_owned()
        if not success:
            print("SCORE_CLOCK_PHASE=" + json.dumps({"phase": "stopped_requires_readback", "module_phase": trend.get("MODULE_PHASE"), "owner": drain.owner}), flush=True)


def remote_module_loader(contents):
    # Keep the SSH exec argument below the host's per-argument limit.
    packed = base64.b64encode(zlib.compress(json.dumps(contents).encode(), 9)).decode()
    return ("import base64,zlib,json\ncontents=json.loads(zlib.decompress(base64.b64decode(" + repr(packed) + ")))\n"
            "modules={}\nfor n,s in contents.items():\n m={'__name__':'score_clock_'+n};exec(compile(s,n,'exec'),m);modules[n]=m\n")


def publish(repo, deploy, ssh_connection, transfer):
    import runpy
    if subprocess.check_output(["git", "status", "--porcelain"], cwd=repo).strip(): raise RuntimeError("score_clock_source_dirty")
    subprocess.run(["git", "merge-base", "--is-ancestor", SOURCE_BASE, "HEAD"], cwd=repo, check=True)
    validate_changes(subprocess.check_output(["git", "diff", "--name-only", SOURCE_BASE, "HEAD"], cwd=repo).decode().splitlines())
    deploy["verify_local_source_preflight"](repo)
    identity = deploy["release_source_identity"](repo)
    subprocess.run([deploy["local_npm_executable"](), "run", "build:worker", "--silent"], cwd=repo, check=True)
    body = (repo / MODULE).read_bytes()
    if subprocess.check_output(["git", "status", "--porcelain"], cwd=repo).strip() or subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo).decode().strip() != identity["local_sha"]: raise RuntimeError("score_clock_source_changed_during_build")
    contents = {n: (repo / "scripts" / f).read_text(encoding="utf-8") for n, f in {
        "clock": "baota-score-clock-release.py", "ai": "baota-admin-ai-release.py", "trend": "baota-account-trend-release.py", "drain": "baota-account-claim-drain.py"}.items()}
    load = remote_module_loader(contents)
    with ssh_connection(deploy) as ssh:
        key = ssh.get_transport().get_remote_server_key()
        if "SHA256:" + base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=") != FINGERPRINT: raise RuntimeError("score_clock_host_changed")
        code = load + "r=modules['clock']['Path'](modules['clock']['ROOT']);a=modules['ai'];print('SCOUTOPS_RESULT='+json.dumps({'status':True,'backend':a['backend_inventory'](r),'index':a['sha']((r/'frontend/index.html').read_bytes()),'release':a['sha']((r/'config/release.env').read_bytes()),'python':a['python_identity'](r)}))"
        before = deploy["remote_python"](ssh, "import json\n" + code, timeout=45)
        if before["backend"].get(MODULE) != BEFORE: raise RuntimeError("score_clock_live_module_already_changed")
        package = {"source": identity["local_sha"], "backend_before": before["backend"], "index_before": before["index"], "release_before": before["release"], "python_before": before["python"],
                   "files": {MODULE: {"before": BEFORE, "after": sha(body), "content": base64.b64encode(body).decode()}}}
        with tempfile.TemporaryDirectory(prefix="scoutops-score-clock-upload-") as temp:
            local = Path(temp) / "score-clock.json"; local.write_bytes(json.dumps(package).encode()); digest = sha(local.read_bytes())
            remote = ROOT + "/runtime/tmp/score-clock-" + identity["local_sha"] + ".json"; owned = False
            def ownership():
                nonlocal owned
                owned = True
            try:
                transfer(ssh, local, remote, ownership)
                code = load + "print('SCOUTOPS_RESULT='+json.dumps(modules['clock']['run_remote'](modules['clock']['Path'](" + repr(remote) + ")," + repr(digest) + ",modules)))"
                return deploy["remote_python"](ssh, "import json\n" + code, timeout=300)
            finally:
                if owned:
                    code = "from pathlib import Path\nimport json\np=Path(" + repr(remote) + ")\nassert p.parent==Path(" + repr(ROOT + "/runtime/tmp") + ") and not p.is_symlink()\ntry:p.unlink()\nexcept FileNotFoundError:pass\nprint('SCOUTOPS_RESULT='+json.dumps({'status':True}))"
                    deploy["remote_python"](ssh, code, timeout=20)
