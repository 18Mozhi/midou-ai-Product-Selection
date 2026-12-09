"""Pinned Amazon10001 module/environment overlay via the original Node installer."""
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
SOURCE_BASE = "602cfac3d131aef0a61687ad85570cd3c5bed6a1"
ENGINE = "packages/playwright-crawler/dist/index.js"
BEFORE = {
    "packages/config/dist/index.js": "67ded4d7af2b84ec6faf6b23fffb35f0a68ed1ea5c72780f70cf13ae0dd6ee0c",
    ENGINE: "d4e31b575851c4f352a5e8a53922fae4355a5d6400486a4e40ca0fe7255a8a06",
    "packages/playwright-crawler/dist/amazon-administrator-session.js": "a62c3696a1a487f148e1fbaa1dcb4b2c16698811a83f17213109949f853d4aea",
    "packages/playwright-crawler/dist/amazon-delivery-request.js": "2460a3942e2d00c0234018c3427aff351b71cc4e510339bee562ee07a5f5d2a7",
    "packages/playwright-crawler/dist/amazon-administrator-session.d.ts": "cbf265ef770eafd5694175f3b1eccf99020f8dbc267673ff0335bcd569ff3bc9",
}
FILES = frozenset(BEFORE)
SHA = lambda body: hashlib.sha256(body).hexdigest()
FINGERPRINT = "SHA256:omYsp4YswjE74Wcjse5JEUnK/anwwi5rVZc0J4WV2m4"
SOURCE_FILES = frozenset({
    "packages/config/src/index.ts", "packages/playwright-crawler/src/index.ts",
    "packages/playwright-crawler/src/amazon-administrator-session.ts",
    "packages/playwright-crawler/src/amazon-delivery-request.ts", "config/env.example",
    "apps/web/src/components/CollectionSourceCenter.vue", "scripts/deploy-account-baota.py",
    "scripts/baota-account-trend-release.py", "scripts/baota-amazon-region-release.py",
})

def validate_changes(names):
    if (not {"packages/config/src/index.ts", "packages/playwright-crawler/src/amazon-administrator-session.ts"}.issubset(names)
            or any(n not in SOURCE_FILES and not n.startswith(("docs/", "tests/")) for n in names)):
        raise RuntimeError("amazon_region_source_scope_invalid")

def rewrite_postal(body):
    if not isinstance(body, bytes) or not 0 < len(body) <= 131072:
        raise RuntimeError("amazon_region_environment_invalid")
    lines = body.splitlines(keepends=True)
    matches = [i for i, line in enumerate(lines) if re.match(rb"\s*(?:export\s+)?AMAZON_PUBLIC_DELIVERY_POSTAL_CODE\s*=", line)]
    if len(matches) > 1:
        raise RuntimeError("amazon_region_duplicate_postal")
    if matches:
        i = matches[0]
        value = lines[i].split(b"=", 1)[1].strip().strip(b"\"'")
        if value not in (b"94404", b"10001"):
            raise RuntimeError("amazon_region_unreviewed_postal")
        newline = b"\r\n" if lines[i].endswith(b"\r\n") else b"\n" if lines[i].endswith(b"\n") else b""
        lines[i] = b"AMAZON_PUBLIC_DELIVERY_POSTAL_CODE=10001" + newline
        return b"".join(lines)
    return body + (b"" if body.endswith(b"\n") else b"\n") + b"AMAZON_PUBLIC_DELIVERY_POSTAL_CODE=10001\n"

def prepare(root, package, read_file, ai):
    if (package.get("protocol") != "amazon-region-v1" or package.get("runtime_base") != BASE
            or package.get("postal") != "10001" or set(package.get("files", {})) != FILES
            or not re.fullmatch(r"[a-f0-9]{40}", str(package.get("source_sha")))
            or ai["backend_inventory"](root) != package.get("backend_before")
            or any(package["backend_before"].get(n) != h for n, h in BEFORE.items())):
        raise RuntimeError("amazon_region_package_or_baseline_changed")
    replacements = {}
    for name, item in package["files"].items():
        path = root / "backend" / name
        if path.is_symlink() or path.resolve(strict=True) != path or path.stat().st_nlink != 1:
            raise RuntimeError("amazon_region_module_path_unsafe")
        old = read_file(path, 131072)
        body = base64.b64decode(item["content"], validate=True)
        if (item["before"] != BEFORE[name] or SHA(old) != BEFORE[name]
                or not 0 < len(body) <= 131072 or SHA(body) != item["after"]):
            raise RuntimeError("amazon_region_module_payload_invalid")
        if name in {ENGINE, "packages/config/dist/index.js", "packages/playwright-crawler/dist/amazon-administrator-session.js"} and body == old:
            raise RuntimeError("amazon_region_required_change_missing")
        if body != old:
            replacements[path] = (body, SHA(old), SHA(body))
    env = root / "config/product_scout.env"
    if env.is_symlink() or env.resolve(strict=True) != env or env.stat().st_nlink != 1:
        raise RuntimeError("amazon_region_environment_path_unsafe")
    old = read_file(env, 131072)
    if SHA(old) != package["env_before_sha256"]:
        raise RuntimeError("amazon_region_environment_drift")
    body = rewrite_postal(old)
    if body != old:
        replacements[env] = (body, SHA(old), SHA(body))
    # The generic installer must verify the authorized new environment, not
    # incorrectly demand the old ZIP. No other environment byte is changed.
    return replacements, {env: body}

def snapshot(root, ai, static):
    assets = {}
    for p in (root / "frontend/assets").iterdir():
        if (not p.is_file() or p.is_symlink() or p.stat().st_nlink != 1
                or not re.fullmatch(r"[A-Za-z0-9_.-]+", p.name)):
            raise RuntimeError("amazon_region_existing_asset_unsafe")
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

def run_remote(upload, digest, modules):
    import sys
    sys.path[:0] = ["/www/server/panel", "/www/server/panel/class"]
    import public
    root = Path(ROOT)
    ai, trend, drain_ns, static = (modules[n] for n in ("ai", "trend", "drain", "static"))
    if (upload.parent != root / "runtime/tmp" or upload.is_symlink() or not upload.is_file()
            or not 0 < upload.stat().st_size <= 32 * 1024 * 1024 or SHA(upload.read_bytes()) != digest):
        raise RuntimeError("amazon_region_upload_invalid")
    p = json.loads(upload.read_bytes())
    before = p["before"]
    node_package = dict(p, backend_before=before["backend"], env_before_sha256=before["env_before_sha256"])
    ai["control_health"](root, BASE)
    replacements, expected_env = prepare(root, node_package, lambda path, limit: path.read_bytes(), ai)
    body = base64.b64decode(p["frontend"], validate=True)
    if SHA(body) != p["frontend_sha256"]:
        raise RuntimeError("amazon_region_frontend_digest_invalid")
    static["read_bundle"](body)
    expected = dict(before["backend"])
    expected.update({n: v["after"] for n, v in p["files"].items()})
    def protect(check_index=True):
        current = snapshot(root, ai, static)
        if (current["backend"] != expected or current["python"] != before["python"]
                or current["release_sha256"] != before["release_sha256"] or current["stable"] != before["stable"]
                or any(current["baseline_assets"].get(n) != h for n, h in before["baseline_assets"].items())
                or any(path.read_bytes() != value for path, value in expected_env.items())
                or check_index and current["index_before"] != before["index_before"]):
            raise RuntimeError("amazon_region_protected_state_drift")
    if snapshot(root, ai, static) != before:
        raise RuntimeError("amazon_region_before_snapshot_changed")
    drain = drain_ns["BaselineClaimDrain"](root, ai["NODE"])
    complete = False
    front = None
    front_created = False
    try:
        print("SCOUTOPS_REGION_PHASE=" + json.dumps({"phase": "pause_requested", "owner": drain.owner}), flush=True)
        drain.pause(); drain.drain(); drain.verify_final()
        trend["install"].__globals__["prepare_amazon_region"] = lambda r, data, read: prepare(r, data, read, ai)
        node = trend["install"](ROOT, BASE, "", p["source_sha"], "", "", amazon_region=node_package)
        print("SCOUTOPS_REGION_PHASE=" + json.dumps({"phase": "node_installed", "node": node}), flush=True)
        protect()
        drain.resume_owned(); drain.verify_active(BASE)
        ai["control_health"](root, BASE)
        front = root / "runtime/tmp" / ("amazon-region-front-" + p["source_sha"] + ".tar.gz")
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
                   "postal": "10001", "no_database_operation": True, "no_deadletter_replay": True,
                   "formal_amazon_health_verified": False}
        target = root / "runtime/verification" / ("amazon-region-release-" + p["source_sha"] + ".json")
        fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as stream:
            json.dump(receipt, stream); stream.flush(); os.fsync(stream.fileno())
        complete = True
        return receipt
    finally:
        if not complete:
            print("SCOUTOPS_REGION_PHASE=" + json.dumps({"phase": "interrupted", "module_phase": trend.get("MODULE_PHASE"), "owner": drain.owner}), flush=True)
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
        raise RuntimeError("amazon_region_clean_remote_main_required")
    deploy["verify_production_sha_history"](repo, BASE, source)
    validate_changes(git("diff", "--name-only", SOURCE_BASE, source).splitlines())
    deploy["verify_local_source_preflight"](repo)
    for name in ("build",):
        subprocess.run([deploy["local_npm_executable"](), "run", name], cwd=repo, check=True)
    if git("status", "--porcelain") or git("rev-parse", "HEAD") != source:
        raise RuntimeError("amazon_region_source_changed_during_build")
    scripts = repo / "scripts"
    contents = {n: (scripts / f).read_text(encoding="utf-8") for n, f in {
        "region": "baota-amazon-region-release.py", "ai": "baota-admin-ai-release.py",
        "trend": "baota-account-trend-release.py", "drain": "baota-account-claim-drain.py",
        "static": "baota-account-static-release.py"}.items()}
    with ssh_connection(deploy) as ssh:
        key = ssh.get_transport().get_remote_server_key()
        if "SHA256:" + base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=") != FINGERPRINT:
            raise RuntimeError("amazon_region_host_changed")
        probe = "modules={}\n"
        for n in ("ai", "static", "region"):
            probe += "ns={}\nexec(compile(" + repr(contents[n]) + ",'probe','exec'),ns)\nmodules[" + repr(n) + "]=ns\n"
        probe += "r=modules['region']['Path'](" + repr(ROOT) + ")\nprint(modules['region']['json'].dumps(modules['region']['snapshot'](r,modules['ai'],modules['static'])))\n"
        si, so, se = ssh.exec_command(deploy["PANEL_PYTHON"] + " -B -", timeout=60)
        si.write(probe); si.channel.shutdown_write(); raw = so.read(); error = se.read(); status = so.channel.recv_exit_status()
        if status:
            raise RuntimeError("amazon_region_snapshot_failed:" + SHA(error))
        before = json.loads(raw)
        dist = repo / "apps/web/dist"
        bundle = io.BytesIO()
        with tarfile.open(fileobj=bundle, mode="w:gz") as tar:
            for path in sorted([dist / "index.html", *list((dist / "assets").iterdir())]):
                if not path.is_file() or path.is_symlink():
                    raise RuntimeError("amazon_region_build_asset_invalid")
                data = path.read_bytes(); member = tarfile.TarInfo(path.relative_to(dist).as_posix())
                member.size = len(data); member.mode = 0o644; tar.addfile(member, io.BytesIO(data))
        frontend = bundle.getvalue()
        p = {"protocol": "amazon-region-v1", "runtime_base": BASE, "postal": "10001", "source_sha": source,
             "before": before, "frontend": base64.b64encode(frontend).decode(), "frontend_sha256": SHA(frontend),
             "files": {n: {"before": BEFORE[n], "after": SHA((repo / n).read_bytes()),
                           "content": base64.b64encode((repo / n).read_bytes()).decode()} for n in FILES}}
        with tempfile.TemporaryDirectory(prefix="scoutops-amazon-region-release-") as temp:
            local = Path(temp) / "release.json"; local.write_bytes(json.dumps(p).encode())
            remote = ROOT + "/runtime/tmp/amazon-region-" + source + ".json"; digest = SHA(local.read_bytes())
            transfer(ssh, local, remote)
            code = "contents=" + repr(contents) + "\nremote=" + repr(remote) + "\ndigest=" + repr(digest) + "\n" + '''from pathlib import Path
import json,hashlib
modules={}
try:
 for n,src in contents.items():
  ns={"__name__":"amazon_region_"+n};exec(compile(src,n,"exec"),ns);modules[n]=ns
 result=modules["region"]["run_remote"](Path(remote),digest,modules)
 print("SCOUTOPS_RESULT="+json.dumps(result),flush=True)
except Exception as exc:
 import re,sys
 message=str(exc)
 code=message if re.fullmatch(r"(?:amazon_region|trend|account_release|admin_ai|frontend)_[a-z0-9_]+",message) else type(exc).__name__
 print("SCOUTOPS_REGION_ERROR="+code,file=sys.stderr,flush=True)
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
                raise RuntimeError("amazon_region_interrupted_inspect_phase_no_blind_retry")
            return json.loads(rows[0])
