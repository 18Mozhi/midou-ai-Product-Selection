"""Explicit administrator presentation release; reuse the no-backup static coordinator."""
import base64
import hashlib
import io
import json
from pathlib import Path
import re
import runpy
import subprocess
import tarfile
import tempfile

ROOT = "/www/wwwroot/ai选品"
RUNTIME = "1b622274a6871d9d1ac3986223359b539a82aa76"
UI_SOURCE = "7ec1eee7f50587ccdaad32b731357fa26f60cc4d"
BEFORE_INDEX = "5f861bab285018e6ec3d1379cd77243718514867f00fd879529e260bc0a76af2"
EXPECTED_INDEX = "f51b611a5854bec399759b151edd00c7122e1ca935d3f95777b8c2d120013a27"
FINGERPRINT = "SHA256:omYsp4YswjE74Wcjse5JEUnK/anwwi5rVZc0J4WV2m4"
sha = lambda body: hashlib.sha256(body).hexdigest()
TOOLING = frozenset({"scripts/baota-admin-presentation-release.py", "scripts/deploy-account-baota.py", "tests/unit/test_admin_presentation_release.py", "docs/platform-admin-clean-layout.md", "docs/feature-map.json"})


def validate_source_changes(changed):
    if not changed or set(changed) - TOOLING:
        raise RuntimeError("admin_presentation_unapproved_source_changes")


def snapshot(root, ai, native, static):
    assets = {}
    for p in (root / "frontend/assets").iterdir():
        if not p.is_file() or p.is_symlink() or not re.fullmatch(r"[A-Za-z0-9_.-]+", p.name):
            raise RuntimeError("admin_presentation_unsafe_existing_asset")
        assets["assets/" + p.name] = sha(p.read_bytes())
    stable = {}
    for name in static["STABLE"]:
        p = root / "frontend" / name
        if p.is_symlink() or p.resolve(strict=True) != p:
            raise RuntimeError("admin_presentation_unsafe_stable_asset")
        stable[name] = sha(p.read_bytes())
    return {"index": sha((root / "frontend/index.html").read_bytes()),
            "backend": ai["backend_inventory"](root), "node": native["node_identity"](root, ai),
            "python": ai["python_identity"](root),
            "release": sha((root / "config/release.env").read_bytes()), "assets": assets, "stable": stable}


def verify_snapshot(current, before, index=None):
    for key in ("backend", "node", "python", "release", "stable"):
        if current[key] != before[key]:
            raise RuntimeError("admin_presentation_protected_runtime_drift:" + key)
    if any(current["assets"].get(n) != h for n, h in before["assets"].items()):
        raise RuntimeError("admin_presentation_old_asset_drift")
    if current["index"] != (sha(index) if index is not None else BEFORE_INDEX):
        raise RuntimeError("admin_presentation_index_drift")


def install(upload, digest, modules):
    import os
    import sys
    sys.path[:0] = ["/www/server/panel", "/www/server/panel/class"]
    import public
    root = Path(ROOT)
    if upload.parent != root / "runtime/tmp" or upload.is_symlink() or not upload.is_file() or not 0 < upload.stat().st_size <= 32 * 1024 * 1024 or sha(upload.read_bytes()) != digest:
        raise RuntimeError("admin_presentation_upload_invalid")
    plan = json.loads(upload.read_bytes())
    if set(plan) != {"source", "before", "frontend", "frontend_sha256"} or not re.fullmatch(r"[a-f0-9]{40}", plan["source"]):
        raise RuntimeError("admin_presentation_plan_invalid")
    ai, native, static = (modules[n] for n in ("ai", "native", "static"))
    before = plan["before"]
    if before["index"] != BEFORE_INDEX:
        raise RuntimeError("admin_presentation_baseline_not_authorized")
    verify_snapshot(snapshot(root, ai, native, static), before)
    body = base64.b64decode(plan["frontend"], validate=True)
    if sha(body) != plan["frontend_sha256"]:
        raise RuntimeError("admin_presentation_bundle_digest_invalid")
    files, _ = static["read_bundle"](body)
    if sha(files["index.html"]) != EXPECTED_INDEX or any(not (n == "index.html" or n.startswith("assets/")) for n in files):
        raise RuntimeError("admin_presentation_bundle_scope_invalid")
    def check(build, index=None, assets=None):
        verify_snapshot(snapshot(root, ai, native, static), before, index)
        return ai["control_health"](root, build, index, assets)
    check(RUNTIME)
    archive = root / "runtime/tmp" / ("admin-presentation-" + plan["source"] + ".tar.gz")
    fd = os.open(archive, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(body); stream.flush(); os.fsync(stream.fileno())
        result = static["install"](root, archive, sha(body), plan["source"], RUNTIME, public, check)
    finally:
        archive.unlink()
    receipt = {"status": True, "scope": "administrator_presentation_frontend_only", "source_sha": plan["source"],
               "frontend": result, "availability": check(RUNTIME, files["index.html"]),
               "node_unchanged": before["node"], "python_unchanged": before["python"],
               "backend_unchanged": True, "stable_assets_unchanged": True, "old_assets_preserved": len(before["assets"]),
               "no_restart": True, "no_database_operation": True}
    path = root / "runtime/verification" / ("admin-presentation-release-" + plan["source"] + ".json")
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as stream:
        json.dump(receipt, stream); stream.flush(); os.fsync(stream.fileno())
    return receipt


def publish(repo, deploy, ssh_connection, transfer):
    if subprocess.check_output(["git", "status", "--porcelain"], cwd=repo).strip():
        raise RuntimeError("admin_presentation_dirty_source")
    subprocess.run(["git", "merge-base", "--is-ancestor", UI_SOURCE, "HEAD"], cwd=repo, check=True)
    changed = subprocess.check_output(["git", "diff", "--name-only", UI_SOURCE, "HEAD"], cwd=repo).decode().splitlines()
    validate_source_changes(changed)
    deploy["verify_local_source_preflight"](repo)
    identity = deploy["release_source_identity"](repo)
    subprocess.run([deploy["local_node_executable"](), "scripts/build-admin-ai-native-frontend.mjs", "--admin-presentation"], cwd=repo, check=True)
    if subprocess.check_output(["git", "status", "--porcelain"], cwd=repo).strip() or subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo).decode().strip() != identity["local_sha"]:
        raise RuntimeError("admin_presentation_source_changed_during_build")
    dist = repo / "apps/web/dist-ai-native"
    if sha((dist / "index.html").read_bytes()) != EXPECTED_INDEX:
        raise RuntimeError("admin_presentation_verified_build_not_reproduced")
    modules = {n: (repo / "scripts" / f).read_text(encoding="utf-8") for n, f in {
        "presentation": "baota-admin-presentation-release.py", "ai": "baota-admin-ai-release.py",
        "native": "baota-admin-ai-navigation.py", "static": "baota-account-static-release.py"}.items()}
    load = "contents=" + repr(modules) + "\nmodules={}\nfor n,s in contents.items():\n m={'__name__':'presentation_'+n};exec(compile(s,n,'exec'),m);modules[n]=m\n"
    with ssh_connection(deploy) as ssh:
        key = ssh.get_transport().get_remote_server_key()
        if "SHA256:" + base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=") != FINGERPRINT:
            raise RuntimeError("admin_presentation_host_changed")
        code = load + "print('SCOUTOPS_RESULT='+modules['presentation']['json'].dumps({'status':True,'before':modules['presentation']['snapshot'](modules['presentation']['Path'](modules['presentation']['ROOT']),modules['ai'],modules['native'],modules['static'])}))"
        before = deploy["remote_python"](ssh, code, timeout=60)["before"]
        if before["index"] != BEFORE_INDEX:
            raise RuntimeError("admin_presentation_formal_baseline_changed")
        bundle = io.BytesIO()
        with tarfile.open(fileobj=bundle, mode="w:gz") as tar:
            for path in sorted([dist / "index.html", *(dist / "assets").iterdir()]):
                if not path.is_file() or path.is_symlink(): raise RuntimeError("admin_presentation_build_invalid")
                body = path.read_bytes(); member = tarfile.TarInfo(path.relative_to(dist).as_posix())
                member.size = len(body); member.mode = 0o644; tar.addfile(member, io.BytesIO(body))
        body = bundle.getvalue()
        plan = {"source": identity["local_sha"], "before": before, "frontend": base64.b64encode(body).decode(), "frontend_sha256": sha(body)}
        with tempfile.TemporaryDirectory(prefix="scoutops-admin-presentation-upload-") as temp:
            local = Path(temp) / "presentation.json"; local.write_bytes(json.dumps(plan).encode())
            digest = sha(local.read_bytes()); remote = ROOT + "/runtime/tmp/admin-presentation-" + identity["local_sha"] + ".json"
            owned = False
            def ownership():
                nonlocal owned
                owned = True
            try:
                transfer(ssh, local, remote, ownership)
                code = load + "print('SCOUTOPS_RESULT='+modules['presentation']['json'].dumps(modules['presentation']['install'](modules['presentation']['Path'](" + repr(remote) + ")," + repr(digest) + ",modules)))"
                return deploy["remote_python"](ssh, code, timeout=180)
            finally:
                if owned:
                    code = "from pathlib import Path\nimport json\np=Path(" + repr(remote) + ")\nassert p.parent==Path("+repr(ROOT+"/runtime/tmp")+") and not p.is_symlink()\ntry:p.unlink()\nexcept FileNotFoundError:pass\nprint('SCOUTOPS_RESULT='+json.dumps({'status':True}))"
                    deploy["remote_python"](ssh, code, timeout=20)
