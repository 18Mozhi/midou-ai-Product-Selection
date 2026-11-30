"""Exact five-Worker-module intake switch release; no frontend, Python, DB or backup."""
import base64
import hashlib
import json
from pathlib import Path
import runpy
import subprocess
import zlib

SOURCE_BASE = "97078d9a42fe3ad019d02c1c48f94cfb0528b32e"
RUNTIME_BASE = "1b622274a6871d9d1ac3986223359b539a82aa76"
BASE_HASHES = {'apps/worker/dist/automatic-intake-capacity-policy.js': 'f19a3d1aafed2644ed174edcaaec153edd09bce1f7a0af5c941056235e6922b1', 'apps/worker/dist/core-collection-projection-worker.js': '9cf41c0022bc59432712ecbf79b8cbcbdd6ff287ae8a38d805a56f5f1b8edc9a', 'apps/worker/dist/trend-projection-persistence.js': '9cc42bf6c9b318826dffb0a35ea3d1a9b5eb690ed4adfec5f864a7e638e86b98', 'apps/worker/dist/automatic-source-scheduler.js': '478d1abf0c4a7d796063a69570772167fddba22f1a49fcc6dec46884fa1e7f2b', 'apps/worker/dist/intelligence-source-recovery.js': '6f59b23655e89ba52816ab9a1054dab15061544d9ddf1ce4eac935adcd61f7c9'}
PROTECTED_HASHES = {'backend/apps/api/dist/amazon-public-browser-health.js': 'd91d69d5551b0d14d723c41855003450306c969971995c5cc748039014fe5610', 'backend/apps/api/dist/credential-asset-routes.js': '176dbe8f80dbc71fb3c829fc10c7701fedff542541f03cd2b829f2d23897c024', 'backend/apps/api/dist/credential-asset-service.js': '2da49c42cbcab78f650bf3e14e9a5b020433c491e87ab147f91c21544fabc838', 'backend/apps/api/dist/mysql-credential-asset-repository.js': 'f1b38152e7418a2fe648d350dc5489730dd72b21ecf3ec19075774d564e46fb3', 'backend/apps/api/dist/mysql-crawler-runtime-repository.js': 'e82e9c7b78507bec0bbf6db3015489628047b46678405f2ab09626dfb8ec1c15', 'backend/apps/api/dist/server.js': '810c02aa02983d7360bf14c30ece46d2259fad7be4978b05800c8c4be11fa7e0', 'backend/packages/playwright-crawler/dist/index.js': 'a0a46930f0e299d643bebc68c9beefb05b8b9b6f330a941a7b758779cc7385fb', 'backend/scripts/run-playwright-crawler.mjs': 'db03113e63d746898ecb52dd2d9a1044a1441107f58566d9572557008c5e2cf8', 'backend/apps/api/dist/amazon-cookie-session-service.js': '73d5af06faa856f43ee4fa9f7abe36d3d04d5469a62d476180f4bbad2587edfc', 'backend/packages/playwright-crawler/dist/amazon-administrator-session.js': 'a62c3696a1a487f148e1fbaa1dcb4b2c16698811a83f17213109949f853d4aea', 'backend/packages/playwright-crawler/dist/amazon-delivery-context.js': '94a06bae3395056e8a438cc9cee2f380c759f72ffe5b9bcdefa48a969a7fd306', 'backend/packages/playwright-crawler/dist/public-http-transport.js': '8414c831da0ef0409212157028c69d9d78ad6cea4a58633b25edc15739c733e1', 'backend/packages/provider-sources/dist/index.js': '26d4531235632a1fcb837020a80b061d10fdfffc778a3a67e37751d8a1a77354', 'backend/apps/worker/dist/queue-scheduler.js': '7593ebd43e2da78148de0342b1c41c3e7a20df7057619d88bad9120c19849c58', 'backend/apps/worker/dist/worker-queue-registry.js': '81a51e4891a38f0d040fe44ba64a393f16f467244e16921b4b16d98759178785', 'backend/apps/worker/dist/trend-projection-account-queue.js': '5d46cfb0a50aac48b7c5893d64fa7ce3dc6a4ecc4d3c14694653d12dd0f0cbea', 'python/scoutops_crawler/public_http.py': 'efcf9127fbb85a648d9e59128dcf929727d012b566f72bc3e29eb24ffe32d7e2', 'config/product_scout.env': '3ddefece4f92af669453166df2869d0820f62b01d801b328d8a61e73bd4d1f18', 'config/release.env': 'ed332e911ac1ddc632a8a929486fcd79506072016b6f125fb63a21daa230f3e0'}


def validate_changes(names):
    required = {n.replace("/dist/", "/src/").removesuffix(".js") + ".ts" for n in BASE_HASHES}
    allowed = required | {"scripts/deploy-account-baota.py", "scripts/baota-account-trend-release.py",
                          "scripts/baota-collection-intake-release.py"}
    if not required.issubset(names) or any(n not in allowed and not n.startswith(("docs/", "tests/")) for n in names):
        raise RuntimeError("intake_release_unrelated_or_missing_change")


def prepare(root, manifest, read_file):
    if tuple(manifest) != tuple(BASE_HASHES):
        raise RuntimeError("intake_release_manifest_changed")
    replacements = {}
    for name, (before, encoded, after) in manifest.items():
        path = root / "backend" / name
        if before != BASE_HASHES[name] or hashlib.sha256(read_file(path, 131072)).hexdigest() != before:
            raise RuntimeError("intake_release_live_module_drift")
        data = zlib.decompress(base64.b64decode(encoded, validate=True))
        if before == after or not 0 < len(data) <= 131072 or hashlib.sha256(data).hexdigest() != after:
            raise RuntimeError("intake_release_payload_invalid")
        replacements[path] = (data, before, after)
    protected = {}
    for name, digest in PROTECTED_HASHES.items():
        path = root / name
        data = read_file(path, 262144)
        if hashlib.sha256(data).hexdigest() != digest:
            raise RuntimeError("intake_release_protected_module_drift")
        protected[path] = data
    return replacements, protected


def transpile(repo, source, name):
    code = """import ts from 'typescript';let s='';for await(const c of process.stdin)s+=c;
process.stdout.write(ts.transpileModule(s.replaceAll('\\r\\n','\\n'),{fileName:process.argv[1],compilerOptions:{
module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022,sourceMap:true}}).outputText.replaceAll('\\r\\n','\\n'));"""
    return subprocess.run(["node", "--input-type=module", "-e", code, Path(name).name],
                          input=source, cwd=repo, capture_output=True, check=True).stdout


def manifest_for(repo, sha):
    manifest = {}
    for name, expected in BASE_HASHES.items():
        src = name.replace("/dist/", "/src/").removesuffix(".js") + ".ts"
        old = transpile(repo, subprocess.check_output(["git", "show", SOURCE_BASE + ":" + src], cwd=repo), src)
        if hashlib.sha256(old).hexdigest() != expected:
            raise RuntimeError("intake_release_source_baseline_drift")
        new = transpile(repo, subprocess.check_output(["git", "show", sha + ":" + src], cwd=repo), src)
        after = hashlib.sha256(new).hexdigest()
        if after == expected or not 0 < len(new) <= 131072:
            raise RuntimeError("intake_release_candidate_invalid")
        manifest[name] = (expected, base64.b64encode(zlib.compress(new)).decode(), after)
    return manifest


def publish(repo, expected_runtime, expected_module, deploy, ssh_connection):
    if expected_runtime != RUNTIME_BASE or expected_module != next(iter(BASE_HASHES.values())):
        raise RuntimeError("intake_release_baseline_argument_mismatch")
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=repo).decode().strip()
    sha = git("rev-parse", "HEAD")
    if (git("status", "--porcelain") or
        deploy["normalize_github_repository"](git("remote", "get-url", "origin")).lower() != deploy["EXPECTED_GITHUB_REPOSITORY"].lower() or
        git("ls-remote", "--exit-code", "origin", "refs/heads/main") != sha + "\trefs/heads/main"):
        raise RuntimeError("intake_release_requires_clean_approved_main")
    validate_changes(git("diff", "--name-only", SOURCE_BASE, sha).splitlines())
    deploy["verify_production_sha_history"](repo, RUNTIME_BASE, sha)
    manifest = manifest_for(repo, sha)
    if git("rev-parse", "HEAD") != sha or git("status", "--porcelain"):
        raise RuntimeError("intake_release_source_changed")
    scripts = repo / "scripts"
    args = (deploy["PROJECT_ROOT"], RUNTIME_BASE, next(iter(BASE_HASHES.values())), sha, "",
            hashlib.sha256(b"").hexdigest(), None, False, None, manifest, "intake_switch")
    source = "trend=" + repr((scripts / "baota-account-trend-release.py").read_text(encoding="utf-8")) + \
        "\nrecipe=" + repr(Path(__file__).read_text(encoding="utf-8")) + \
        "\ndrain_code=" + repr((scripts / "baota-account-claim-drain.py").read_text(encoding="utf-8")) + \
        "\nargs=" + repr(args) + "\nnode=" + repr(deploy["NODE_BIN"]) + r'''
import json
ns={"__name__":"intake_trend"};exec(compile(trend,"intake_trend","exec"),ns)
rs={"__name__":"intake_recipe"};exec(compile(recipe,"intake_recipe","exec"),rs)
ds={"__name__":"intake_drain"};exec(compile(drain_code,"intake_drain","exec"),ds)
ns["prepare_collection_intake"]=rs["prepare"]
drain=ds["BaselineClaimDrain"](ns["Path"](args[0]),node)
try:
 result=ns["install_with_claim_drain"](ns["install"],args,drain)
 result["drain_samples"]=drain.samples
except Exception as error:
 result={"status":False,"phase":ns["MODULE_PHASE"],"message":ns["MODULE_PHASE"]+":"+ns["release_error_code"](error),"drain_samples":drain.samples}
print("SCOUTOPS_RESULT="+json.dumps(result))
'''
    protocol = runpy.run_path(str(scripts / "baota-amazon-cookie-release.py"))
    with ssh_connection(deploy) as ssh:
        coordinator = runpy.run_path(str(scripts / "deploy-account-baota.py"))
        # Startup rejects even an unleased orphan run. An active-lease-only
        # four-zero sample is not sufficient evidence that API can restart.
        counts = coordinator["probe_standalone_crawler"](ssh, deploy, scripts)
        coordinator["require_drained_crawler"](counts)
        return protocol["execute_remote"](ssh, deploy, source)
