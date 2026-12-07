"""Assemble the fixed no-backup production package from a verified local build."""

import argparse
import hashlib
import io
import json
import pathlib
import re
import runpy
import subprocess
import sys
import tarfile

ENTRYPOINTS = (
    "serve-account-production-evidence-suffix.mjs", "task-cleanup-node-only-probe.mjs",
    "serve-task-cleanup-node-only.mjs", "lib/task-definition-projection.mjs", "lib/task-dba-trigger-coordinator.mjs",
    "lib/task-dba-credential-connector.mjs",
    "lib/task-dba-identity.mjs", "lib/task-dba-capability-preflight.mjs",
    "serve-account-production-cutover.mjs", "run-playwright-crawler.mjs", "collection-claim-maintenance.mjs",
    "production-route-catalog.mjs", "verify-production-product.mjs",
    "verify-production-api-coverage.mjs", "verify-production-core-e2e.mjs",
    "run-baota-production-acceptance.mjs", "run-baota-selection-acceptance.mjs",
)
ASSETS = (
    "config/route-catalog.json", "config/api-coverage-metadata.json",
    "infra/baota/production-acceptance-manifest.json", "infra/baota/selection-acceptance-manifest.json",
    "infra/baota/service-manifest.json", "config/env.example", "config/schema.json",
    "database/bootstrap/schema_migrations.sql", "verification/api-operation-evidence.schema.json",
    "docs/openapi.yaml",
)
MIGRATION = "0197_retire_tenancy_roots.up.sql"
HEX40 = re.compile(r"[0-9a-f]{40}")
HEX64 = re.compile(r"[0-9a-f]{64}")
JS_LOAD = re.compile(r"(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)[\"'](\.{1,2}/[^\"']+)[\"']")
BLOCKED_PATHS = {"tests", "__pycache__", "node_modules", ".git", ".cache", "backups"}
MAX_MEMBER_BYTES = 64 * 1024 * 1024
MAX_PACKAGE_BYTES = 512 * 1024 * 1024
MAX_PACKAGE_FILES = 12000


def script_closure(repo):
    scripts = (repo / "scripts").resolve(strict=True)
    result = set()
    remaining = [scripts / name for name in ENTRYPOINTS]
    while remaining:
        item = remaining.pop()
        path = item.resolve(strict=True)
        if path.is_relative_to(repo / "packages") and path.suffix == ".js" and "dist" in path.relative_to(repo).parts:
            if item.is_symlink() or not path.is_file():
                raise RuntimeError("account_release_unexpected_compiled_dependency")
            result.add(path)  # Already added by the fixed workspace dist rule.
            continue
        if not path.is_relative_to(scripts) or path.suffix != ".mjs" or item.is_symlink():
            raise RuntimeError("account_release_unexpected_script_dependency")
        if path in result:
            continue
        if "backup" in path.name or "rehearse-" in path.name:
            raise RuntimeError("account_release_forbidden_script_dependency")
        result.add(path)
        content = path.read_text(encoding="utf-8")
        remaining.extend(path.parent / part for part in JS_LOAD.findall(content))
    return sorted(result)


def compiled_dist_files(repo, node):
    raw = subprocess.check_output([node, "scripts/account-release-dist-files.mjs"], cwd=repo)
    return json.loads(raw)


def add_compiled_dist(add, dist, workspace, emitted):
    if not emitted or not dist.is_dir() or dist.is_symlink():
        raise RuntimeError(f"account_release_dist_manifest_missing:{workspace}")
    for name in emitted:
        path = pathlib.PurePosixPath(name)
        if path.is_absolute() or ".." in path.parts or ":" in name or "\\" in name:
            raise RuntimeError(f"account_release_dist_manifest_invalid:{workspace}")
        source = dist.joinpath(*path.parts)
        if not source.resolve().is_relative_to(dist.resolve()) or any(
            parent.is_symlink() for parent in (source, *source.parents) if parent.is_relative_to(dist)
        ):
            raise RuntimeError(f"account_release_symlink_in_payload:{workspace}")
        add(source, f"backend/{workspace}/dist/{name}")


def payload_members(repo, node, *, node_only=False):
    repo = repo.resolve(strict=True)
    result = {}
    dist_files = compiled_dist_files(repo, node)

    def add(source, dest):
        if not source.is_file() or source.is_symlink() or not source.resolve().is_relative_to(repo):
            raise RuntimeError(f"account_release_invalid_payload_member:{dest}")
        if dest in result:
            raise RuntimeError(f"account_release_duplicate_member:{dest}")
        result[dest] = source

    def tree(source, dest):
        if not source.is_dir() or source.is_symlink() or not source.resolve().is_relative_to(repo):
            raise RuntimeError(f"account_release_missing_directory:{dest}")
        for path in sorted(source.rglob("*")):
            rel = path.relative_to(source)
            if BLOCKED_PATHS.intersection(rel.parts) or path.suffix in {".pyc", ".map", ".tsbuildinfo"}:
                continue
            if path.name == ".env" or path.name.startswith(".env.") or path.suffix in {".pem", ".key", ".sqlite", ".sqlite3"}:
                raise RuntimeError(f"account_release_unexpected_sensitive_member:{dest}")
            if path.is_symlink():
                raise RuntimeError(f"account_release_symlink_in_payload:{dest}")
            if path.is_file():
                add(path, f"{dest}/{rel.as_posix()}")

    if not node_only:
        tree(repo / "apps/web/dist", "frontend")
    for name in ("package.json", "package-lock.json", *ASSETS):
        add(repo / name, f"backend/{name}")
    for group in ("apps", "packages"):
        for manifest in sorted((repo / group).glob("*/package.json")):
            rel = manifest.parent.relative_to(repo).as_posix()
            add(manifest, f"backend/{rel}/package.json")
            if rel == "apps/web":
                continue
            add_compiled_dist(add, manifest.parent / "dist", rel, dist_files.pop(rel, None))
    if dist_files:
        raise RuntimeError("account_release_dist_manifest_has_unknown_workspace")
    for script in script_closure(repo):
        name = f"backend/{script.relative_to(repo).as_posix()}"
        if script.is_relative_to(repo / "scripts"):
            add(script, name)
        elif name not in result:
            raise RuntimeError(f"account_release_compiled_dependency_not_packaged:{name}")
    tree(repo / "database/migrations", "backend/database/migrations")
    if not node_only:
        tree(repo / "apps/crawler/scoutops_crawler", "python/scoutops_crawler")
        add(repo / "apps/crawler/pyproject.toml", "python/pyproject.toml")
    required = ["backend/apps/backend/dist/server.js", "backend/apps/worker/dist/index.js",
                f"backend/database/migrations/{MIGRATION}"]
    if not node_only:
        required += ["frontend/index.html", "python/scoutops_crawler/__main__.py"]
    for name in required:
        if name not in result:
            raise RuntimeError(f"account_release_required_member_missing:{name}")
    return result


def release_metadata(identity, version, plan_sha):
    sha = identity.get("local_sha", "")
    if (not HEX40.fullmatch(sha) or sha != identity.get("remote_sha") or
            identity.get("remote_branch") != "main" or
            str(identity.get("repository", "")).lower() != "18mozhi/midou-ai-product-selection" or
            not isinstance(plan_sha, str) or not HEX64.fullmatch(plan_sha) or
            not isinstance(version, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.-]+)?", version)):
        raise RuntimeError("account_release_invalid_source_identity")
    return {
        "BUILD_SHA": sha, "APP_VERSION": version,
        "RELEASE_SOURCE_LOCAL_SHA": sha, "RELEASE_SOURCE_REMOTE_SHA": sha,
        "RELEASE_SOURCE_REMOTE_BRANCH": "main", "RELEASE_SOURCE_REPOSITORY": identity["repository"],
        "RELEASE_SOURCE_MIGRATION_VERSION": MIGRATION, "ACCOUNT_SCOPE_MODE": "retired",
    }


def build_account_archive(repo, expected_plan_sha, output, *, node_only=False):
    repo = pathlib.Path(repo).resolve(strict=True)
    deploy = runpy.run_path(str(repo / "scripts/deploy-baota.py"))
    if subprocess.check_output(["git", "status", "--porcelain"], cwd=repo).strip():
        raise RuntimeError("account_release_source_must_be_clean")
    identity = deploy["release_source_identity"](repo)
    deploy["verify_local_source_preflight"](repo)
    if node_only:
        # Reuse the existing dependency plan and scripts, without running Vue or
        # touching Python. Production concurrency is unchanged.
        raw = subprocess.check_output([deploy["local_node_executable"](), "--input-type=module", "-e",
            "import {loadWorkspaceBuildPlan} from './scripts/build-workspaces.mjs';"
            "const p=await loadWorkspaceBuildPlan();const web=p.nodes.find(n=>n.script==='build:web');"
            "if(p.nodes.some(n=>n.script!=='build:web'&&n.dependencies.includes(web?.name)))throw Error('node_depends_on_web');"
            "console.log(JSON.stringify(p.levels.flat().filter(n=>n.script!=='build:web').map(n=>n.script)));"], cwd=repo)
        scripts = json.loads(raw)
        if not scripts or any(not re.fullmatch(r"build:[a-z0-9-]+", s) or s == "build:web" for s in scripts):
            raise RuntimeError("task_cleanup_node_build_plan_invalid")
        for script in scripts:
            subprocess.run([deploy["local_npm_executable"](), "run", script, "--silent"], cwd=repo, check=True)
    else:
        subprocess.run([deploy["local_npm_executable"](), "run", "build"], cwd=repo, check=True)
    subprocess.run(["node", "--test", "tests/unit/account-api-startup-entry.test.mjs",
                    "tests/m01-04/account-authorization-summary.test.mjs"], cwd=repo, check=True)
    if node_only:
        subprocess.run([sys.executable,"-B","-m","unittest","discover","-s","tests/unit","-p","test_baota_task_purged_runtime.py"],cwd=repo,check=True)
        subprocess.run([sys.executable,"-B","-m","unittest","discover","-s","tests/unit","-p","test_baota_account_node_only_install.py"],cwd=repo,check=True)
        subprocess.run([deploy["local_node_executable"](), "--test", "tests/unit/worker-scheduler.test.mjs",
                        "tests/unit/task-cleanup-approved-policy.test.mjs", "tests/unit/task-cleanup-node-only-session.test.mjs",
                        "tests/unit/task-compatibility-rebase-executor.test.mjs", "tests/unit/task-rebase-approved-session.test.mjs",
                        "tests/unit/task-definition-projection.test.mjs", "tests/unit/task-completed-compatibility.test.mjs", "tests/unit/task-purged-runtime-approved-session.test.mjs", "tests/unit/task-dba-trigger-coordinator.test.mjs",
                        "tests/unit/task-dba-credential-connector.test.mjs", "tests/unit/task-dba-capability-preflight.test.mjs"], cwd=repo, check=True)
    else:
        deploy["verify_local_build_preflight"](repo)
    if (subprocess.check_output(["git", "status", "--porcelain"], cwd=repo).strip() or
            subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo).decode().strip() != identity["local_sha"]):
        raise RuntimeError("account_release_build_changed_source")
    plan_sha = compiled_plan_sha(repo, deploy)
    if plan_sha != expected_plan_sha:
        raise RuntimeError("account_release_package_plan_digest_mismatch")
    if node_only:
        return write_account_archive(repo, identity, plan_sha, output, deploy["local_node_executable"](), node_only=True)
    return write_account_archive(repo, identity, plan_sha, output, deploy["local_node_executable"]())


def verify_account_archive(path, expected_build_sha, expected_plan_sha, *, fileobj=None, visit=None, node_only=False):
    if not HEX40.fullmatch(expected_build_sha) or not HEX64.fullmatch(expected_plan_sha):
        raise RuntimeError("account_release_archive_binding_invalid")
    hashes = {}
    manifest = metadata = None
    size = 0
    with tarfile.open(path, mode="r|gz", fileobj=fileobj) as archive:
        for entry in archive:
            path_parts = entry.name.split("/")
            if (not entry.isfile() or entry.name in hashes or len(hashes) >= MAX_PACKAGE_FILES or
                    not 0 <= entry.size <= MAX_MEMBER_BYTES or
                    any(not part or part in {".", ".."} or "\\" in part or ":" in part for part in path_parts) or
                    BLOCKED_PATHS.intersection(path_parts) or
                    path_parts[-1].startswith(".env") or pathlib.PurePosixPath(entry.name).suffix in {".key", ".pem", ".sqlite", ".sqlite3"} or
                    not ((len(path_parts) == 1 and entry.name in {"release.env", "manifest.json"}) or
                         (len(path_parts) > 1 and path_parts[0] in ({"backend"} if node_only else {"backend", "frontend", "python"})))):
                raise RuntimeError("account_release_archive_unsafe_member")
            size += entry.size
            if size > MAX_PACKAGE_BYTES:
                raise RuntimeError("account_release_archive_size_limit")
            with archive.extractfile(entry) as file:
                data = file.read()
            if len(data) != entry.size:
                raise RuntimeError("account_release_archive_short_member")
            hashes[entry.name] = hashlib.sha256(data).hexdigest()
            if visit is not None:
                visit(entry.name, data)
            if entry.name == "manifest.json":
                manifest = json.loads(data)
            if entry.name == "release.env":
                pairs = [line.split("=", 1) for line in data.decode().splitlines()]
                metadata = dict(pairs)
                if len(metadata) != len(pairs):
                    raise RuntimeError("account_release_archive_duplicate_metadata")
    hashes.pop("manifest.json", None)
    expected_manifest = {
            "schema": 1, "build_sha": expected_build_sha, "plan_sha256": expected_plan_sha,
            "migration": MIGRATION, "files": hashes,
            }
    if node_only:
        expected_manifest["runtime_scope"] = "node_only"
    if (not isinstance(manifest, dict) or manifest != expected_manifest or not isinstance(metadata, dict) or metadata != release_metadata({
                "local_sha": expected_build_sha, "remote_sha": expected_build_sha, "remote_branch": "main",
                "repository": metadata.get("RELEASE_SOURCE_REPOSITORY"),
            }, metadata.get("APP_VERSION"), expected_plan_sha)):
        raise RuntimeError("account_release_archive_identity_or_checksum_mismatch")
    required = {
        "frontend/index.html", "backend/apps/backend/dist/server.js", "backend/apps/worker/dist/index.js",
        "backend/scripts/run-account-production-cutover.mjs", "backend/scripts/serve-account-production-cutover.mjs",
        "python/scoutops_crawler/__main__.py",
        f"backend/database/migrations/{MIGRATION}", "release.env",
    }
    if node_only:
        required -= {"frontend/index.html", "python/scoutops_crawler/__main__.py"}
        required |= {"backend/package-lock.json", "backend/scripts/collection-claim-maintenance.mjs",
                     "backend/scripts/serve-task-cleanup-node-only.mjs", "backend/scripts/task-cleanup-node-only-probe.mjs",
                     "backend/scripts/lib/task-cleanup-approved-policy.mjs",
                     "backend/scripts/lib/task-rebase-approved-session.mjs",
                     "backend/scripts/lib/task-completed-compatibility.mjs",
                     "backend/scripts/lib/task-completed-approved-session.mjs",
                     "backend/scripts/lib/task-purged-runtime-approved-session.mjs",
                     "backend/scripts/lib/task-complete-definitions.mjs",
                     "backend/scripts/lib/task-definition-projection.mjs",
                     "backend/scripts/lib/task-dba-trigger-coordinator.mjs",
                     "backend/scripts/lib/task-dba-credential-connector.mjs",
                     "backend/scripts/lib/task-dba-identity.mjs",
                     "backend/scripts/lib/task-dba-capability-preflight.mjs",
                     "backend/scripts/lib/task-compatibility-runner.mjs"}
    if not required.issubset(hashes):
        raise RuntimeError("account_release_archive_required_files_missing")
    return {"build_sha": expected_build_sha, "plan_sha256": expected_plan_sha, "files": len(hashes),
            **({"runtime_scope": "node_only"} if node_only else {})}


def write_account_archive(repo, identity, plan_sha, output, node, *, node_only=False):
    version = json.loads((repo / "package.json").read_text(encoding="utf-8"))["version"]
    metadata = release_metadata(identity, version, plan_sha)
    members = payload_members(repo, node, node_only=True) if node_only else payload_members(repo, node)
    hashes = {}

    def append(archive, name, data):
        entry = tarfile.TarInfo(name)
        entry.mode = 0o644
        entry.size = len(data)
        archive.addfile(entry, io.BytesIO(data))
        hashes[name] = hashlib.sha256(data).hexdigest()

    created = False
    try:
        with pathlib.Path(output).open("xb") as handle:
            created = True
            with tarfile.open(fileobj=handle, mode="w:gz") as archive:
                for name, source in sorted(members.items()):
                    data = source.read_bytes()
                    if node_only:
                        data.decode("utf-8")  # This bundle contains text, not native dependencies.
                        data = data.replace(b"\r\n", b"\n")
                    append(archive, name, data)
                append(archive, "release.env", "".join(f"{key}={value}\n" for key, value in metadata.items()).encode())
                manifest = {
                    "schema": 1, "build_sha": metadata["BUILD_SHA"], "plan_sha256": plan_sha,
                    "migration": MIGRATION, "files": hashes,
                }
                if node_only:
                    manifest["runtime_scope"] = "node_only"
                append(archive, "manifest.json", json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode())
        return verify_account_archive(output, metadata["BUILD_SHA"], plan_sha, node_only=node_only)
    except BaseException:
        if created:
            pathlib.Path(output).unlink()
        raise


def verify_node_only_archive(path, build, plan, *, fileobj=None, visit=None):
    return verify_account_archive(path, build, plan, fileobj=fileobj, visit=visit, node_only=True)


def build_node_only_archive(repo, plan, output):
    return build_account_archive(repo, plan, output, node_only=True)


def compiled_plan_sha(repo, deploy):
    raw = subprocess.check_output([deploy["local_node_executable"](), "scripts/plan-account-retirement-production.mjs"], cwd=repo)
    plan = json.loads(raw)
    if plan["forward"][-1]["name"] != MIGRATION or plan["target_database"] != "product_scout":
        raise RuntimeError("account_release_plan_contract_invalid")
    return plan["plan_sha256"]


def main():
    parser = argparse.ArgumentParser(description="Audit the built local account-release payload (no SSH)")
    parser.add_argument("--inspect", action="store_true", required=True)
    parser.parse_args()
    repo = pathlib.Path(__file__).resolve().parent.parent
    deploy = runpy.run_path(str(repo / "scripts/deploy-baota.py"))
    plan_sha = compiled_plan_sha(repo, deploy)
    members = payload_members(repo, deploy["local_node_executable"]())
    print(json.dumps({"status": "local_payload_inputs_verified", "deployable": False,
                      "files": len(members), "script_files": sum(name.startswith("backend/scripts/") for name in members),
                      "plan_sha256": plan_sha, "target_migration": MIGRATION}))


if __name__ == "__main__":
    main()
