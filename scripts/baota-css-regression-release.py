"""Exact CSS/composition overlay: five Node files, static assets, no database writes."""
import base64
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

ROOT = "/www/wwwroot/ai选品"
BASE = "bcbb9986c5bf5ea58fe8368ca10f646b2d168e14"
FEATURE = "6c16c34e509dbcbdef7b1c301c911aaee05cd21f"
PARENT = "3571a0a7b17042c4c7b9cec8deb119c526058d6e"
FINGERPRINT = "SHA256:omYsp4YswjE74Wcjse5JEUnK/anwwi5rVZc0J4WV2m4"
BEFORE_INDEX = "bdf72caa477562f9305c22fb6a4e6820b7e36708bc322a9791e4889c86e0dcb6"
AFTER_INDEX = "5bc93c9ddd12c9f638ec884176e94cf06eb245d96c7d49f01a6addd4cf76257f"
BEFORE = {
    "apps/api/dist/bootstrap/create-operations-runtime.js": None,
    "apps/worker/dist/worker-provider-runtime.js": None,
    "apps/worker/dist/worker-runtime-lifecycle.js": None,
    "apps/api/dist/server.js": "264de9f02f7d081916da788986b7b28624c844f55f9c95b75c3ecf1b14547f71",
    "apps/worker/dist/index.js": "1070ae55742eac7dd26fbbdc0edd33b4b8ddb50fe402f7f4eec0a7afb5b01cb8",
}
AFTER = {
    "apps/api/dist/bootstrap/create-operations-runtime.js": "196d21c2661a1f53a6b6f5df0e96e172dbf5c73c11ad41355bdf18a5287e81c7",
    "apps/worker/dist/worker-provider-runtime.js": "6a8e95b3a8bbbf02c3b293d10864b84e6b99f23a533fc4e90986dc15bd2cbda3",
    "apps/worker/dist/worker-runtime-lifecycle.js": "b9263314636432db2ae207e1f1838b1ba4ff0fb7421f0e68f3d07d927d199fd2",
    "apps/api/dist/server.js": "2b153deac1f4434071f19e6c12aaff703ef311b4863e64f6776aaf44f5f91891",
    "apps/worker/dist/index.js": "3d7b432ea000740c5e61e784e8f21e4ebc033e3c3861e5e2a67523daf1cd1779",
}
TOOLING = frozenset({
    "scripts/deploy-account-baota.py", "scripts/baota-account-trend-release.py",
    "scripts/baota-css-regression-release.py", "docs/feature-map.json",
    "docs/local-css-regression-release.md", "tests/unit/test_css_regression_release.py",
})
sha = lambda data: hashlib.sha256(data).hexdigest()


def validate_changes(names):
    if not names or set(names) - TOOLING:
        raise RuntimeError("css_release_unapproved_source_change")


def prepare(root, package, read_file, ai):
    if set(package["files"]) != set(BEFORE) or ai["backend_inventory"](root) != package["backend_before"]:
        raise RuntimeError("css_release_exact_inventory_changed")
    result = {}
    # New dependencies precede the two importing entrypoints.
    for name, before in BEFORE.items():
        path = root / "backend" / name
        row = package["files"][name]
        if path.parent.resolve(strict=True) != path.parent or path.is_symlink():
            raise RuntimeError("css_release_unsafe_module_path")
        if (row.get("before") != before or package["backend_before"].get(name) != before
                or (before is None and path.exists())
                or (before is not None and sha(read_file(path, 131072)) != before)):
            raise RuntimeError("css_release_pristine_module_changed")
        body = base64.b64decode(row["content"], validate=True)
        if (not 0 < len(body) <= 131072 or row.get("after") != AFTER[name]
                or sha(body) != AFTER[name]):
            raise RuntimeError("css_release_compiled_module_changed")
        result[path] = (body, before, AFTER[name])
    return result, {}


def snapshot(root, ai, static):
    for directory in (root, root / "config", root / "runtime", root / "runtime/tmp",
                      root / "runtime/verification", root / "frontend", root / "frontend/assets"):
        if not directory.is_dir() or directory.resolve(strict=True) != directory:
            raise RuntimeError("css_release_unsafe_snapshot_directory")
    protected = [root / "config/product_scout.env", root / "config/release.env",
                 root / "frontend/index.html", *[root / "frontend" / n for n in static["STABLE"]]]
    for path in protected:
        if (not path.is_file() or path.is_symlink() or path.stat().st_nlink != 1
                or path.resolve(strict=True) != path):
            raise RuntimeError("css_release_unsafe_snapshot_file")
    assets = {}
    for p in (root / "frontend/assets").iterdir():
        if (not p.is_file() or p.is_symlink() or p.stat().st_nlink != 1
                or not re.fullmatch(r"[A-Za-z0-9_.-]+", p.name)):
            raise RuntimeError("css_release_unsafe_existing_asset")
        assets["assets/" + p.name] = sha(p.read_bytes())
    return {
        "backend": ai["backend_inventory"](root),
        "python": ai["python_identity"](root),
        "env": sha((root / "config/product_scout.env").read_bytes()),
        "release": sha((root / "config/release.env").read_bytes()),
        "index": sha((root / "frontend/index.html").read_bytes()),
        "assets": assets,
        "stable": {n: sha((root / "frontend" / n).read_bytes()) for n in static["STABLE"]},
    }


def verify_snapshot(current, before, installed=False, index=None):
    expected = dict(before["backend"])
    if installed:
        expected.update(AFTER)
    if (current["backend"] != expected or current["python"] != before["python"]
            or any(current[k] != before[k] for k in ("env", "release", "stable"))
            or any(current["assets"].get(n) != h for n, h in before["assets"].items())
            or current["index"] != (index or before["index"])):
        raise RuntimeError("css_release_protected_state_drift")


def run_remote(upload, digest, modules):
    import sys
    import urllib.request
    import urllib.error
    sys.path[:0] = ["/www/server/panel", "/www/server/panel/class"]
    import public
    ai, trend, drain_ns, static = (modules[n] for n in ("ai", "trend", "drain", "static"))
    root = Path(ROOT)
    if (upload.parent != root / "runtime/tmp" or upload.is_symlink() or not upload.is_file()
            or not 0 < upload.stat().st_size < 32 * 1024 * 1024 or sha(upload.read_bytes()) != digest):
        raise RuntimeError("css_release_upload_invalid")
    p = json.loads(upload.read_bytes())
    if (set(p) != {"protocol", "source_sha", "before", "files", "frontend", "frontend_sha256"}
            or p["protocol"] != "css-regression-v1" or not re.fullmatch(r"[a-f0-9]{40}", p["source_sha"])
            or p["before"]["index"] != BEFORE_INDEX):
        raise RuntimeError("css_release_package_invalid")
    before = p["before"]
    node_package = {"files": p["files"], "backend_before": before["backend"]}
    prepare(root, node_package, lambda path, limit: path.read_bytes(), ai)
    verify_snapshot(snapshot(root, ai, static), before)
    body = base64.b64decode(p["frontend"], validate=True)
    if sha(body) != p["frontend_sha256"]:
        raise RuntimeError("css_release_frontend_digest_invalid")
    files, _ = static["read_bundle"](body)
    if sha(files["index.html"]) != AFTER_INDEX:
        raise RuntimeError("css_release_frontend_source_changed")
    def strict_health(build, index=None, assets=None, scheduler=None):
        result = ai["control_health"](root, build, index, assets, scheduler)
        if result.get("status") != "available":
            raise RuntimeError("css_release_not_strictly_available")
        return result
    strict_health(BASE)
    drain = drain_ns["BaselineClaimDrain"](root, ai["NODE"])
    journal = root / "runtime/verification" / ("css-regression-release-" + p["source_sha"] + ".jsonl")
    fd = os.open(journal, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    complete = False
    front = None
    front_owned = False
    with os.fdopen(fd, "w") as audit:
        def note(phase, **values):
            row = dict(phase=phase, source_sha=p["source_sha"], **values)
            audit.write(json.dumps(row) + "\n"); audit.flush(); os.fsync(audit.fileno())
            print("SCOUTOPS_CSS_PHASE=" + json.dumps(row), flush=True)
        note("prepared", index_before=before["index"], python=before["python"])
        try:
            drain.pause(); drain.drain(); drain.verify_final()
            note("four_zero_gate_verified", samples=drain.samples)
            verify_snapshot(snapshot(root, ai, static), before)
            def owned_maintenance_health(base):
                if base != "http://127.0.0.1:4101":
                    raise RuntimeError("css_release_wrong_health_target")
                status = drain.claim_action("status")
                if status["paused"] is not True or status["maintenanceId"] != drain.owner:
                    raise RuntimeError("css_release_pause_owner_changed")
                drain.verify_final()
                try:
                    response = urllib.request.urlopen(base + "/api/v1/health/available", timeout=4)
                except urllib.error.HTTPError as error:
                    if error.code != 503:
                        raise
                    response = error
                with response:
                    return json.load(response)["data"]
            trend["install"].__globals__["prepare_css_regression"] = lambda r, data, read: prepare(r, data, read, ai)
            node = trend["install"](ROOT, BASE, "", p["source_sha"], "", "",
                css_regression=node_package, pre_repair_available=owned_maintenance_health)
            note("node_installed", receipt=node)
            verify_snapshot(snapshot(root, ai, static), before, installed=True)
            drain.resume_owned(); drain.verify_active(BASE)
            strict_health(BASE)
            front = root / "runtime/tmp" / ("css-regression-front-" + p["source_sha"] + ".tar.gz")
            fd = os.open(front, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
            front_owned = True
            with os.fdopen(fd, "wb") as stream:
                stream.write(body); stream.flush(); os.fsync(stream.fileno())
            def check(build, index=None, assets=None, scheduler=None):
                verify_snapshot(snapshot(root, ai, static), before, installed=True,
                    index=sha(index) if index is not None else None)
                return strict_health(build, index, assets, scheduler)
            frontend = static["install"](root, front, p["frontend_sha256"], p["source_sha"], BASE,
                public, check, required_node=AFTER)
            verify_snapshot(snapshot(root, ai, static), before, installed=True, index=AFTER_INDEX)
            receipt = {"status": True, "source_sha": p["source_sha"], "feature_sha": FEATURE,
                "runtime_base": BASE, "node": node, "frontend": frontend,
                "availability": strict_health(BASE), "claim_drain_samples": drain.samples,
                "python_identity_unchanged": before["python"], "no_database_mutation": True}
            note("completed", receipt=receipt)
            complete = True
            return receipt
        finally:
            if not complete:
                phase = trend["install"].__globals__.get("MODULE_PHASE")
                note("interrupted", module_phase=phase, owner=drain.owner)
                if phase == "not_installed":
                    verify_snapshot(snapshot(root, ai, static), before)
                    drain.resume_owned()
            if front_owned and front is not None and not front.is_symlink() and sha(front.read_bytes()) == p["frontend_sha256"]:
                front.unlink()


def compile_module(repo, revision, name):
    source = name.replace("/dist/", "/src/").removesuffix(".js") + ".ts"
    raw = subprocess.check_output(["git", "show", revision + ":" + source], cwd=repo)
    code = """import ts from 'typescript';let s='';for await(const c of process.stdin)s+=c;
process.stdout.write(ts.transpileModule(s.replaceAll('\\r\\n','\\n'),{fileName:process.argv[1],compilerOptions:{
module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022,sourceMap:true}}).outputText.replaceAll('\\r\\n','\\n'));"""
    return subprocess.check_output(["node", "--input-type=module", "-e", code, Path(source).name], cwd=repo, input=raw)


def publish(repo, deploy, ssh_connection, transfer):
    identity = deploy["release_source_identity"](repo)
    source = identity["local_sha"]
    if subprocess.check_output(["git", "status", "--porcelain"], cwd=repo).strip():
        raise RuntimeError("css_release_source_not_clean")
    deploy["verify_production_sha_history"](repo, FEATURE, source)
    validate_changes(subprocess.check_output(["git", "diff", "--name-only", FEATURE, source], cwd=repo).decode().splitlines())
    deploy["verify_local_source_preflight"](repo)
    for job in ("build:api", "build:worker", "build:web", "verify:frontend-budget"):
        subprocess.run([deploy["local_npm_executable"](), "run", job], cwd=repo, check=True)
    if subprocess.check_output(["git", "status", "--porcelain"], cwd=repo).strip() or subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo).decode().strip() != source:
        raise RuntimeError("css_release_source_changed_during_build")
    node_files = {}
    for name, before in BEFORE.items():
        if before is not None and sha(compile_module(repo, PARENT, name)) != before:
            raise RuntimeError("css_release_parent_compiler_drift")
        data = compile_module(repo, FEATURE, name)
        if sha(data) != AFTER[name]:
            raise RuntimeError("css_release_feature_compiler_drift")
        node_files[name] = {"before": before, "after": AFTER[name], "content": base64.b64encode(data).decode()}
    scripts = repo / "scripts"
    contents = {n: (scripts / f).read_text(encoding="utf-8") for n, f in {
        "css": "baota-css-regression-release.py", "ai": "baota-admin-ai-release.py",
        "trend": "baota-account-trend-release.py", "drain": "baota-account-claim-drain.py",
        "static": "baota-account-static-release.py"}.items()}
    def modules_source(names):
        text = "modules={}\n"
        for n in names:
            text += "ns={}\nexec(compile(" + repr(contents[n]) + "," + repr(n) + ",'exec'),ns)\nmodules[" + repr(n) + "]=ns\n"
        return text
    with ssh_connection(deploy) as ssh:
        key = ssh.get_transport().get_remote_server_key()
        if "SHA256:" + base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=") != FINGERPRINT:
            raise RuntimeError("css_release_wrong_host")
        probe = modules_source(("ai", "static", "css"))
        probe += "print('SCOUTOPS_RESULT='+modules['css']['json'].dumps({'status':True,'before':modules['css']['snapshot'](modules['css']['Path'](" + repr(ROOT) + "),modules['ai'],modules['static'])}))"
        before = deploy["remote_python"](ssh, probe, timeout=90)["before"]
        if before["index"] != BEFORE_INDEX or any(before["backend"].get(n) != h for n, h in BEFORE.items()):
            raise RuntimeError("css_release_live_baseline_changed")
        dist = repo / "apps/web/dist"
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
            for path in sorted([dist / "index.html", *list((dist / "assets").iterdir())]):
                if path.is_symlink() or not path.is_file():
                    raise RuntimeError("css_release_local_asset_invalid")
                body = path.read_bytes(); member = tarfile.TarInfo(path.relative_to(dist).as_posix())
                member.size = len(body); member.mode = 0o644; tar.addfile(member, io.BytesIO(body))
        frontend = buffer.getvalue()
        static = runpy.run_path(str(scripts / "baota-account-static-release.py"))
        files, _ = static["read_bundle"](frontend)
        if sha(files["index.html"]) != AFTER_INDEX:
            raise RuntimeError("css_release_index_not_reproducible")
        package = {"protocol": "css-regression-v1", "source_sha": source, "before": before,
            "files": node_files, "frontend": base64.b64encode(frontend).decode(), "frontend_sha256": sha(frontend)}
        payload = json.dumps(package).encode()
        upload = ROOT + "/runtime/tmp/css-regression-" + source + ".json"
        with tempfile.TemporaryDirectory(prefix="scoutops-css-release-") as tmp:
            archive = Path(tmp) / "package.json"; archive.write_bytes(payload)
            owned = False
            def on_open():
                nonlocal owned
                owned = True
            try:
                transfer(ssh, archive, upload, on_open)
                command = modules_source(("ai", "trend", "drain", "static", "css"))
                command += "result=modules['css']['run_remote'](modules['css']['Path'](" + repr(upload) + ")," + repr(sha(payload)) + ",modules)\nprint('SCOUTOPS_RESULT='+modules['css']['json'].dumps(result))"
                stdin, stdout, stderr = ssh.exec_command(deploy["PANEL_PYTHON"] + " -B -", timeout=600)
                stdin.write(command); stdin.channel.shutdown_write()
                raw, error = stdout.read(), stderr.read(); status = stdout.channel.recv_exit_status()
                lines = raw.decode().splitlines()
                for line in lines:
                    if line.startswith("SCOUTOPS_CSS_PHASE="):
                        print(line, flush=True)
                if status:
                    raise RuntimeError("css_release_remote_interrupted:" + str(status) + ":" + sha(error))
                results = [json.loads(l.split("=", 1)[1]) for l in lines if l.startswith("SCOUTOPS_RESULT=")]
                if len(results) != 1 or results[0].get("status") is not True:
                    raise RuntimeError("css_release_result_unconfirmed")
                return results[0]
            finally:
                if owned:
                    cleanup = "from pathlib import Path\nimport hashlib,json\np=Path(" + repr(upload) + ")\nassert not p.is_symlink() and p.is_file() and hashlib.sha256(p.read_bytes()).hexdigest()==" + repr(sha(payload)) + "\np.unlink()\nprint('SCOUTOPS_RESULT='+json.dumps({'status':True}))"
                    deploy["remote_python"](ssh, cleanup, timeout=20)
