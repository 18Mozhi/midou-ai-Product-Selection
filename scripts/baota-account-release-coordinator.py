"""Drive the approved, no-backup account cutover on the fixed BaoTa host."""

import contextlib
import hashlib
import io
import json
import os
import pathlib
import re
import select
import subprocess
import tempfile

ROOT = pathlib.Path("/www/wwwroot/ai选品")
NODE = "/www/server/nodejs/v20.19.6/bin/node"
NGINX = "/www/server/nginx/sbin/nginx"
MIGRATION = "0197_retire_tenancy_roots.up.sql"
TASK_CLEANUP_PUBLIC_ASSETS = frozenset({"config/route-catalog.json", "config/env.example", "docs/openapi.yaml"})


def render_account_spa_routes(routes):
    patterns, fallback = [], 0
    for route in routes:
        path = route["path"]
        if route.get("acceptance") == "fallback":
            fallback += 1
            continue
        if not re.fullmatch(r"/(?:[a-zA-Z0-9_:/.-]+)?", path):
            raise RuntimeError("account_release_invalid_route_pattern")
        if (route.get("acceptance") == "internal" or route.get("shell") == "organization_admin" or
                route.get("view") in ("tenancy", "resource-grants") or
                path == "/platform-admin/organizations" or path.startswith("/platform-admin/organizations/")):
            continue
        pattern = "/".join("[^/]+" if item.startswith(":") else re.escape(item).replace(r"\-", "-")
                           for item in path.split("/"))
        patterns.append(pattern if path == "/" else pattern + "/?")
    if fallback != 1 or not patterns or len(set(patterns)) != len(patterns):
        raise RuntimeError("account_release_invalid_route_catalog")
    return "location ~ ^(?:" + "|".join(sorted(patterns)) + ")$ {\n    try_files /index.html =404;\n}\n"


def check_scope_review(review):
    counts = review.get("scope_counts", {})
    records = review.get("record_counts_by_table_and_reason", {})
    reasons = {"shared", "unassigned", "exclusive_owner"}
    required = {"opportunities", "trend_topics", "trend_signals", "competitors", "raw_evidence",
                "collection_tasks", "score_rules", "cost_rules"}
    if (not re.fullmatch(r"[0-9a-f]{64}", review.get("review_sha256", "")) or
            not counts or not set(counts).issubset(reasons) or not required.issubset(records) or
            not all(isinstance(values, dict) and set(values).issubset(reasons) and
                    all(isinstance(value, str) and value.isdecimal() for value in values.values())
                    for values in [counts, *records.values()])):
        raise RuntimeError("account_release_unverified_scope_review")


def coordinate_account_release(steps):
    """Never launch old runtime after entering the potentially destructive step."""
    steps.stage()
    steps.prepare_dependencies_and_routes()
    steps.journal("prepared")
    apply_entered = False
    try:
        steps.quiesce()
        steps.journal("writers_stopped")
        with steps.database_session() as session:
            review = session.prepare()
            check_scope_review(review["review"])
            steps.journal("applying_database")
            apply_entered = True
            database = session.apply(review)
            steps.journal("database_verified")
            steps.install(database, session.fence)
            steps.journal("runtime_installed")
    except Exception:
        if not apply_entered:
            steps.restore_unchanged_baseline()
            steps.journal("baseline_ready_after_preapply_failure")
        raise
    steps.reload_routes()
    steps.activate()
    steps.journal("runtime_ready")
    steps.cleanup()
    return {"status": True, "phase": "runtime_ready", "build_sha": steps.build_sha,
            "migration_receipts": database["forward"]["receipt"]["applied"]}


def coordinate_evidence_suffix(steps, interrupted, old_plan):
    """Accept only the stopped, still-unmodified 0190 boundary."""
    steps.verify_evidence_suffix_journal(interrupted, old_plan)
    steps.assert_stopped()
    steps.stage_path, _ = steps.parts["stage"]["stage_verified_account_runtime"](
        steps.upload, steps.build_sha, steps.plan, steps.archive_sha,
        steps.parts["package"]["verify_account_archive"],
    )
    steps.prepare_dependencies_and_routes()
    with steps.database_session(evidence_suffix=True) as session:
        session.command("verify_suffix")
        session.receive("suffix_verified", None)
        steps.assert_stopped()
        steps.journal("evidence_suffix_applying")
        session.command("apply_suffix")
        database = session.receive("database_verified", None)
        steps.journal("database_verified")
        steps.install(database, session.fence)
        steps.journal("runtime_installed")
    steps.reload_routes()
    steps.activate()
    steps.journal("runtime_ready")
    steps.cleanup()
    return {"status": True, "phase": "runtime_ready", "build_sha": steps.build_sha,
            "migration_receipts": database["forward"]["receipt"]["applied"]}


def coordinate_installed_runtime_recovery(steps, interrupted, old_plan):
    steps.verify_evidence_suffix_journal(interrupted, old_plan, runtime_recovery=True)
    steps.stage_path, _ = steps.parts["stage"]["stage_verified_account_runtime"](
        steps.upload, steps.build_sha, steps.plan, steps.archive_sha,
        steps.parts["package"]["verify_account_archive"],
    )
    steps.prepare_dependencies_and_routes()
    steps._panel("stop_failed_runtime")
    steps.assert_stopped()
    with steps.database_session(runtime_recovery=True) as session:
        session.command("verify_runtime_recovery")
        proof = session.receive("runtime_recovery_verified", None)
        # The prior trusted journal completed its full preservation and ownership
        # check before installing. This path proves the same sealed schema and
        # unchanged plan under the live fence; it never claims to replay DDL.
        database = {"status": "database_verified", "forward": {
            "receipt": proof["receipt"],
            "preservation": {"status": "matched", "scope": "verified_prior_journal"},
            "ownership": {"tenancy_schema": proof["tenancy"]},
        }}
        steps.journal("runtime_recovery_applying")
        steps.install(database, session.fence)
        steps.journal("runtime_installed")
    steps.reload_routes()
    steps.activate()
    steps.journal("runtime_ready")
    steps.cleanup()
    return {"status": True, "phase": "runtime_ready", "build_sha": steps.build_sha,
            "migration_receipts": proof["receipt"]["applied"], "migration_statements_run": 0}


def coordinate_task_cleanup_release(steps, pristine_schema, schema_sha, changes, release_sha, approval_sha, *, rebase=False):
    """Explicit approved full cleanup; never called by a legacy/default CLI."""
    changes = json.loads(json.dumps(changes))
    steps.verify_task_cleanup_approval(pristine_schema, schema_sha, changes, release_sha, approval_sha)
    steps.verify_task_cleanup_baseline_journal()
    steps.journal_task_cleanup("task_cleanup_prepared")
    steps.claim_drain.pause()
    steps._panel("quiesce_node_only")
    steps.preflight_task_cleanup_install(changes)
    with steps.task_cleanup_database_session(pristine_schema, schema_sha, approval_sha=approval_sha) as database:
        if rebase:
            database.rebase_compatibility()
        else:
            database.verify_pristine()
            database.apply_compatibility()
        database.verify_retained()
        purged = database.purge_history()
        database.begin_install()
        installed = steps.install_task_cleanup_node_only(database, changes, steps.staged_manifest_sha)
        identity = steps.complete_task_cleanup_node_identity(database, installed, release_sha)
        database.verify_retained()
    steps.journal_task_cleanup("task_cleanup_database_verified")
    # Recheck explicit window/approval at the complete fixed runtime, not the
    # partially consumed candidate dependency tree. No DB connection is opened.
    steps.verify_task_cleanup_approval(pristine_schema, schema_sha, changes, release_sha, approval_sha, fixed=True)
    steps.activate_task_cleanup_node_only()
    steps.journal_task_cleanup("runtime_ready")
    return {"status": True, "phase": "task_cleanup_runtime_ready", "build_sha": steps.build_sha,
            "release_sha256": identity["release_sha256"], "purge": purged["verification"],
            "task_cleanup_complete": True, "collection_management_complete": False}


def coordinate_completed_task_cleanup_release(steps, pristine_schema, schema_sha, changes, release_sha, approval_sha, owner, pause_sha):
    """Explicit completed-DDL action; never calls compatibility/rebase or grants."""
    if (getattr(steps, "task_cleanup_completed", False) is not True or
            getattr(steps, "task_cleanup_rebase", False) or getattr(steps, "task_cleanup_dba_rebase", False)):
        raise RuntimeError("task_cleanup_completed_explicit_action_required")
    steps.verify_task_cleanup_approval(pristine_schema, schema_sha, changes, release_sha, approval_sha)
    steps.task_cleanup_boundary.adopt_stopped(owner, pause_sha)
    steps.preflight_task_cleanup_install(changes)
    steps.verify_task_cleanup_baseline_journal()
    steps.journal_task_cleanup("task_cleanup_prepared")
    with steps.task_cleanup_database_session(pristine_schema, schema_sha, approval_sha=approval_sha) as database:
        completed = database.verify_completed_compatibility()
        database.verify_retained()
        purged = database.purge_history()
        database.begin_install()
        installed = steps.install_task_cleanup_node_only(database, changes, steps.staged_manifest_sha)
        identity = steps.complete_task_cleanup_node_identity(database, installed, release_sha)
        database.verify_retained()
    steps.journal_task_cleanup("task_cleanup_database_verified")
    steps.verify_task_cleanup_approval(pristine_schema, schema_sha, changes, release_sha, approval_sha, fixed=True)
    steps.activate_task_cleanup_node_only()
    steps.journal_task_cleanup("runtime_ready")
    return dict(status=True, phase="task_cleanup_runtime_ready", build_sha=steps.build_sha,
        release_sha256=identity["release_sha256"], purge=purged["verification"], completed_postcheck=completed,
        migration_statements_run=0, task_cleanup_complete=True, collection_management_complete=False)


def coordinate_purged_task_runtime_release(steps, pristine_schema, schema_sha, changes, release_sha, approval_sha, owner, pause_sha):
    """An acknowledged purge is immutable: this action performs NO DDL or DML."""
    if (getattr(steps, "task_cleanup_purged_runtime", False) is not True or
            getattr(steps, "task_cleanup_completed", False) or getattr(steps, "task_cleanup_rebase", False)):
        raise RuntimeError("task_cleanup_purged_runtime_explicit_action_required")
    steps.verify_task_cleanup_approval(pristine_schema, schema_sha, changes, release_sha, approval_sha)
    steps.task_cleanup_boundary.adopt_stopped(owner, pause_sha)
    steps.preflight_task_cleanup_install(changes)
    steps.verify_task_cleanup_baseline_journal()
    steps.journal_task_cleanup("task_cleanup_prepared")
    with steps.task_cleanup_database_session(pristine_schema, schema_sha, approval_sha=approval_sha) as database:
        proof = database.verify_purged_runtime()
        database.begin_install()
        installed = steps.install_task_cleanup_node_only(database, changes, steps.staged_manifest_sha)
        identity = steps.complete_task_cleanup_node_identity(database, installed, release_sha)
        database.verify_retained()
    steps.journal_task_cleanup("task_cleanup_database_verified")
    steps.verify_task_cleanup_approval(pristine_schema, schema_sha, changes, release_sha, approval_sha, fixed=True)
    steps.activate_task_cleanup_node_only()
    steps.journal_task_cleanup("runtime_ready")
    return dict(status=True, phase="task_cleanup_runtime_ready", build_sha=steps.build_sha,
        release_sha256=identity["release_sha256"], prior_purge_readback=proof,
        migration_statements_run=0, execution_dml_run=0, task_cleanup_complete=True, collection_management_complete=False)


def task_cleanup_audit_continuation(steps):
    modes = [name for name in ("rebase", "completed", "purged_runtime")
             if getattr(steps, "task_cleanup_" + name, False) is True]
    if len(modes) > 1: raise RuntimeError("task_cleanup_conflicting_continuations")
    return modes[0] if modes else None


def task_cleanup_runtime_audit_prefix(steps):
    return "task-purged-runtime-" if task_cleanup_audit_continuation(steps) == "purged_runtime" else ("task-completed-" if task_cleanup_audit_continuation(steps) == "completed" else "task-rebase-")


def checked_task_cleanup_entry(steps, fixed=False):
    stage = steps.stage_path
    installer = steps.parts["install"]
    if installer["sha256_file"](stage / "manifest.json") != getattr(steps, "staged_manifest_sha", None):
        raise RuntimeError("task_cleanup_session_manifest_changed")
    manifest = json.loads((stage / "manifest.json").read_text(encoding="utf-8"))
    name = "backend/scripts/serve-task-cleanup-node-only.mjs"
    expected = manifest.get("files", {}).get(name)
    backend = ROOT / "backend" if fixed else stage / "backend"
    entry = backend / "scripts/serve-task-cleanup-node-only.mjs"
    if (manifest.get("build_sha") != steps.build_sha or not isinstance(expected, str) or
            entry.resolve(strict=True) != entry or installer["sha256_file"](entry) != expected):
        raise RuntimeError("task_cleanup_session_candidate_unbound")
    if fixed:
        installer["task_cleanup_node_inventory"](stage, steps.build_sha, steps.staged_manifest_sha, **({"live_owner":steps.task_cleanup_live_owner} if getattr(steps,"task_cleanup_purged_runtime",False) else {}))
    else:
        for name, digest in manifest["files"].items():
            if name.startswith("backend/"):
                file = stage / name
                if file.resolve(strict=True) != file or installer["sha256_file"](file) != digest:
                    raise RuntimeError("task_cleanup_session_backend_changed")
    return backend, entry


def task_cleanup_changes_sha(changes):
    return hashlib.sha256(json.dumps(changes, ensure_ascii=False, sort_keys=True,
                                     separators=(",", ":")).encode()).hexdigest()


def task_cleanup_dba_cli(steps, cli, *, checking):
    """Only the explicitly selected local action may attach a DBA approval pin."""
    pin = getattr(steps, "task_cleanup_dba_approval_sha", None)
    if getattr(steps, "task_cleanup_dba_rebase", False) is not True:
        if pin is not None:
            raise RuntimeError("task_cleanup_dba_action_required")
        return list(cli)
    expected = "--internal-check-rebase-approval" if checking else "--internal-approved-rebase-stdio"
    if (getattr(steps, "task_cleanup_rebase", False) is not True or
            not re.fullmatch(r"[a-f0-9]{64}", pin or "") or len(cli) != 4 or cli[0] != expected):
        raise RuntimeError("task_cleanup_dba_action_binding_required")
    selected = "--internal-check-dba-rebase-approval" if checking else "--internal-approved-dba-rebase-stdio"
    return [selected, *cli[1:], pin]


def validate_task_cleanup_operation(operation, build, *, allow_rebase=False):
    fields = {"protocol", "build_sha", "pristine_schema", "schema_sha256", "changes",
              "release_before_sha256", "python_hashes", "python_identity", "sealed_records"}
    if allow_rebase:
        fields.add("rebase_options")
    if (not isinstance(build, str) or not re.fullmatch(r"[a-f0-9]{40}", build) or
            not isinstance(operation, dict) or set(operation) != fields or
            operation["protocol"] != ("task-cleanup-operation-v2-rebase" if allow_rebase else "task-cleanup-operation-v1") or operation["build_sha"] != build or
            not isinstance(operation["pristine_schema"], dict) or
            any(not isinstance(operation[k], str) or not re.fullmatch(r"[a-f0-9]{64}", operation[k])
                for k in ("schema_sha256", "release_before_sha256")) or
            not isinstance(operation["sealed_records"], str) or not re.fullmatch(r"[1-9][0-9]{0,19}", operation["sealed_records"]) or
            not isinstance(operation["python_identity"], dict) or set(operation["python_identity"]) != {"pid", "start_ticks"} or
            any(type(v) is not int or v <= 0 for v in operation["python_identity"].values()) or
            not isinstance(operation["python_hashes"], dict) or len(operation["python_hashes"]) != 11 or
            any(not isinstance(v, str) or not re.fullmatch(r"[a-f0-9]{64}", v) for v in operation["python_hashes"].values()) or
            not isinstance(operation["changes"], dict) or not operation["changes"]):
        raise RuntimeError("task_cleanup_operation_invalid")
    for name, spec in operation["changes"].items():
        if (not isinstance(name, str) or (name not in TASK_CLEANUP_PUBLIC_ASSETS and not re.fullmatch(
                r"(?:apps/[a-z0-9-]+/dist/[A-Za-z0-9_./-]+\.(?:js|d\.ts)|packages/[a-z0-9-]+/dist/[A-Za-z0-9_./-]+\.(?:js|d\.ts)|scripts/(?:lib/)?[a-z0-9-]+\.mjs)", name)) or
                any(p in {".", "..", "node_modules"} for p in name.split("/")) or
                not isinstance(spec, dict) or set(spec) != {"before", "after"} or
                not isinstance(spec["after"], str) or not re.fullmatch(r"[a-f0-9]{64}", spec["after"]) or
                (spec["before"] is not None and (not isinstance(spec["before"], str) or not re.fullmatch(r"[a-f0-9]{64}", spec["before"]))) or
                spec["before"] == spec["after"]):
            raise RuntimeError("task_cleanup_operation_changes_invalid")
    if allow_rebase:
        opts = operation["rebase_options"]
        expected = {"expectedRuntimeJournalSha256", "expectedReplacementForwardSha256", "expectedBeforeDefinitionsSha256",
                    "expectedAfterDefinitionsSha256", "reconciliationInput"}
        if (not isinstance(opts, dict) or set(opts) != expected or
                not isinstance(opts["reconciliationInput"], dict) or
                any(not isinstance(opts[k], str) or not re.fullmatch(r"[a-f0-9]{64}", opts[k])
                    for k in expected - {"reconciliationInput"})):
            raise RuntimeError("task_cleanup_rebase_operation_invalid")
    return json.loads(json.dumps(operation))


def coordinate_task_cleanup_node_runtime(steps, pristine_schema, schema_sha, changes, release_sha):
    """Post-compatibility Node runtime phase, NOT a migration/purge grant.

    Caller must already have staged/bound the approved candidate and boundary.
    Failure keeps own pause/Node stopped; never auto-start an older module mix.
    """
    if getattr(steps, "task_cleanup_boundary", None) is None:
        raise RuntimeError("task_cleanup_runtime_boundary_required")
    steps.claim_drain.pause()
    steps._panel("quiesce_node_only")
    steps.preflight_task_cleanup_install(changes)
    with steps.task_cleanup_database_session(pristine_schema, schema_sha) as database:
        database.verify_retained()  # Actual installed compatibility + preservation.
        installed = steps.install_task_cleanup_node_only(database, changes, steps.staged_manifest_sha)
        identity = steps.complete_task_cleanup_node_identity(database, installed, release_sha)
        database.verify_retained()  # Full table/file readback before releasing DB lock.
    steps.activate_task_cleanup_node_only()
    return {"status": True, "phase": "node_runtime_ready", "build_sha": steps.build_sha,
            "release_sha256": identity["release_sha256"], "task_cleanup_complete": False}


class CutoverProcess:
    def __init__(self, process, plan_sha):
        self.process = process
        self.plan_sha = plan_sha

    def receive(self, expected, timeout):
        if not select.select([self.process.stdout], [], [], timeout)[0]:
            raise RuntimeError("account_release_database_response_timeout")
        line = self.process.stdout.readline(1024 * 1024)
        if not line.endswith(b"\n"):
            raise RuntimeError("account_release_database_session_lost")
        value = json.loads(line)
        if value.get("status") != expected:
            raise RuntimeError("account_release_database_response_mismatch")
        return value

    def command(self, action, **values):
        self.process.stdin.write((json.dumps(dict(action=action, **values)) + "\n").encode())
        self.process.stdin.flush()

    def prepare(self):
        self.command("prepare", plan_sha256=self.plan_sha)
        return self.receive("review_required", None)

    def apply(self, review):
        self.command("apply", run_id=review["run_id"], review_sha256=review["review"]["review_sha256"])
        return self.receive("database_verified", None)

    def fence(self):
        self.command("assert_fence")
        self.receive("fenced", 10)


class TaskCleanupProcess(CutoverProcess):
    kind = "task_cleanup_node_only"

    def __init__(self, process, identity, stderr_log=None):
        super().__init__(process, None)
        self.identity = json.loads(json.dumps(identity))
        self.stderr_log = stderr_log

    def receive(self, expected, timeout):
        try:
            return super().receive(expected, timeout)
        except RuntimeError as error:
            if str(error) == "account_release_database_session_lost" and self.stderr_log is not None:
                try:
                    self.stderr_log.seek(0)
                    lines = self.stderr_log.read(4096).decode("utf-8", "replace").strip().splitlines()
                except (OSError, ValueError):
                    lines = []
                if lines and len(lines[-1]) <= 200 and re.fullmatch(
                        r"(?:(?:task_cleanup_session_|task_cleanup_approval_|task_compatibility_|task_purge_|task_rebase_|task_definition_|task_completed_|task_purged_runtime_|cleanup_|account_release_)[a-z0-9_]+|ER_[A-Z0-9_]+|ERR_[A-Z0-9_]+)", lines[-1]):
                    raise RuntimeError("task_cleanup_child_" + lines[-1]) from error
            raise

    def task_cleanup_fence(self, identity):
        if identity != self.identity:
            raise RuntimeError("task_cleanup_session_parent_identity_changed")
        self.command("assert_fence")
        return self.receive("fenced", 30)

    def verify_pristine(self):
        self.command("verify_pristine")
        return self.receive("pristine_verified", None)

    def verify_retained(self):
        self.command("verify_retained")
        return self.receive("retained_verified", None)

    def rebase_compatibility(self):
        self.command("rebase_compatibility")
        result = self.receive("compatibility_verified", None)
        if result.get("rebase") is not True or result.get("executed_statements") != 91:
            raise RuntimeError("task_cleanup_session_rebase_unverified")
        return result

    def verify_completed_compatibility(self):
        self.command("verify_completed_compatibility")
        result = self.receive("compatibility_verified", None)
        if (result.get("completed_postcheck") is not True or result.get("executed_statements") != 0 or
                result.get("completed_statements") != 91):
            raise RuntimeError("task_cleanup_completed_receipt_unverified")
        return result

    def verify_purged_runtime(self):
        self.command("verify_purged_runtime")
        result = self.receive("purged_runtime_verified", None)
        if result.get("executed_statements") != 0 or result.get("executed_dml") != 0 or result.get("execution_tables_empty") != 9:
            raise RuntimeError("task_cleanup_purged_runtime_receipt_unverified")
        return result

    def apply_compatibility(self):
        self.command("apply_compatibility")
        return self.receive("compatibility_verified", None)

    def purge_history(self):
        self.command("purge")
        result = self.receive("purged", None)
        if (result.get("verification", {}).get("status") != "matched" or
                result["verification"].get("execution_tables_empty") != 9):
            raise RuntimeError("task_cleanup_session_purge_unverified")
        return result

    def begin_install(self):
        self.command("begin_install")
        return self.receive("install_intent_recorded", None)


class BaoTaRelease:
    def __init__(self, args, parts):
        self.parts = parts
        self.build_sha = args["build"]
        self.previous = args["previous"]
        self.plan = args["plan"]
        self.archive_sha = args["archive_sha"]
        self.sealed_records = args.get("sealed_records")
        self.upload = ROOT / "config" / ("account-upload-" + self.build_sha + ".tar.gz")
        self.log = ROOT / "config/account-release-state.json"
        self.inc = ROOT / "config/nginx-spa-routes.conf"
        self.site = pathlib.Path("/www/server/panel/vhost/nginx/midouai.medouai.com.conf")
        self.phase = "before_stage"
        self.claim_drain = self.parts["drain"]["BaselineClaimDrain"](ROOT, NODE)

    def _panel(self, action, final_drain=None):
        namespace = self.parts["control"]
        sha = self.build_sha if action in {"activate", "activate_node_only"} else self.previous if action in {
            "resume_baseline", "stop_failed_runtime"
        } else None
        source = namespace["writer_control_source"](action, sha,
                                                    self.baseline if action == "resume_baseline" else None)
        std = io.StringIO()
        boundary = getattr(self, "task_cleanup_boundary", None)
        if action in {"quiesce_node_only", "activate_node_only"} and boundary is None:
            raise RuntimeError("task_cleanup_boundary_adapter_required")
        with contextlib.redirect_stdout(std):
            exec(source, {"verify_final_drain": final_drain,
                          "verify_node_only_boundary": boundary.quiesce if boundary else None,
                          "verify_node_only_resume_boundary": boundary.activate if boundary else None})
        result = next((line.split("=", 1)[1] for line in reversed(std.getvalue().splitlines())
                       if line.startswith("SCOUTOPS_RESULT=")), None)
        if not result:
            raise RuntimeError("account_release_baota_result_missing")
        return json.loads(result)

    @contextlib.contextmanager
    def lock(self, allow_existing=False):
        import fcntl

        path = ROOT / "config/account-release.lock"
        for root in (ROOT, ROOT / "config"):
            self.parts["install"]["canonical_directory"](root)
            if root.stat().st_uid != os.geteuid() or root.stat().st_mode & 0o022:
                raise RuntimeError("account_release_untrusted_root")
        fd = os.open(str(path), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "r+b") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if self.log.is_symlink() or (self.log.exists() and not allow_existing):
                raise RuntimeError("account_release_existing_state_requires_reconciliation")
            yield

    def verify_evidence_suffix_journal(self, interrupted, old_plan, runtime_recovery=False):
        import stat
        fd = os.open(self.log, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as file:
            info = os.fstat(file.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or
                    stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or
                    not 0 < info.st_size < 65536):
                raise RuntimeError("account_release_evidence_suffix_untrusted_journal")
            raw = file.read(65536)
        expected = [dict(phase=phase, build_sha=interrupted, plan_sha=old_plan)
                    for phase in ("prepared", "writers_stopped", "applying_database",
                                  "resuming_database", "resuming_after_prewrites")]
        if runtime_recovery:
            expected += [dict(phase=phase, build_sha=self.previous, plan_sha=self.plan)
                         for phase in ("evidence_suffix_applying", "database_verified", "runtime_installed")]
        if (len(raw) != info.st_size or not raw.endswith(b"\n") or
                [json.loads(line) for line in raw.splitlines()] != expected):
            raise RuntimeError("account_release_evidence_suffix_journal_changed")
        self.phase = expected[-1]["phase"]

    def journal(self, phase):
        with self.log.open("xb" if self.phase == "before_stage" else "ab") as file:
            file.write((json.dumps({"phase": phase, "build_sha": self.build_sha, "plan_sha": self.plan}) + "\n").encode())
            file.flush()
            os.fsync(file.fileno())
        self.log.chmod(0o600)
        self.phase = phase

    def read_task_cleanup_runtime_journal(self):
        import stat

        if self.log != ROOT / "config/account-release-state.json" or self.log.resolve(strict=True) != self.log:
            raise RuntimeError("task_cleanup_runtime_journal_path_invalid")
        fd = os.open(self.log, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as file:
            info = os.fstat(file.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or
                    stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or
                    not 0 < info.st_size <= 65536):
                raise RuntimeError("task_cleanup_runtime_journal_untrusted")
            raw = file.read(65537)
        if len(raw) != info.st_size or not raw.endswith(b"\n"):
            raise RuntimeError("task_cleanup_runtime_journal_incomplete")
        return raw

    def verify_task_cleanup_baseline_journal(self):
        raw = self.read_task_cleanup_runtime_journal()
        try:
            rows = [json.loads(line) for line in raw.splitlines()]
        except (ValueError, UnicodeError):
            raise RuntimeError("task_cleanup_runtime_journal_invalid") from None
        if (not rows or any(not isinstance(row, dict) or set(row) != {"phase", "build_sha", "plan_sha"}
                or not re.fullmatch(r"[a-z_]+", str(row["phase"]))
                or not re.fullmatch(r"[a-f0-9]{40}", str(row["build_sha"]))
                or not re.fullmatch(r"[a-f0-9]{64}", str(row["plan_sha"])) for row in rows) or
                (task_cleanup_audit_continuation(self) is None and
                 rows[-1] != {"phase": "runtime_ready", "build_sha": self.previous, "plan_sha": self.plan})):
            raise RuntimeError("task_cleanup_baseline_runtime_not_ready")
        if getattr(self, "task_cleanup_journal_raw", raw) != raw:
            raise RuntimeError("task_cleanup_runtime_journal_changed")
        if task_cleanup_audit_continuation(self) is not None:
            expected = (getattr(self, "task_cleanup_completed_runtime_journal_sha", None) if task_cleanup_audit_continuation(self) in ("completed", "purged_runtime")
                        else getattr(self, "task_cleanup_rebase_options", {}).get("expectedRuntimeJournalSha256"))
            if not re.fullmatch(r"[a-f0-9]{64}", expected or "") or hashlib.sha256(raw).hexdigest() != expected:
                raise RuntimeError("task_cleanup_rebase_runtime_journal_changed")
            final_row = (json.dumps(dict(phase="runtime_ready", build_sha=self.build_sha, plan_sha=self.plan)) + "\n").encode()
            if len(raw) + len(final_row) > 65536:
                raise RuntimeError("task_cleanup_runtime_journal_capacity_exceeded")
            path = ROOT / ("config/" + task_cleanup_runtime_audit_prefix(self) + self.build_sha + "-runtime.jsonl")
            if path.exists() or path.is_symlink():
                raise RuntimeError("task_cleanup_rebase_runtime_log_exists")
            self.task_cleanup_journal_raw, self.task_cleanup_journal_step = raw, 0
            self.task_cleanup_rebase_runtime_raw = b""
            self.task_cleanup_rebase_runtime_path = path
            self.task_cleanup_rebase_original_tail_phase = rows[-1]["phase"]
            self.phase = "task_rebase_baseline_retained"  # Not an old runtime-ready receipt.
            return
        self.task_cleanup_journal_raw = raw
        self.task_cleanup_journal_step = 0
        self.phase = "runtime_ready"  # Append, never recreate the existing historical journal.

    def read_task_rebase_runtime_audit(self):
        import stat
        path = self.task_cleanup_rebase_runtime_path
        if path != ROOT / ("config/" + task_cleanup_runtime_audit_prefix(self) + self.build_sha + "-runtime.jsonl") or path.resolve(strict=True) != path:
            raise RuntimeError("task_cleanup_rebase_runtime_path_invalid")
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as file:
            info = os.fstat(file.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or
                    stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1 or info.st_size > 65536):
                raise RuntimeError("task_cleanup_rebase_runtime_untrusted")
            return file.read(65537)

    def journal_task_rebase_runtime(self, phase):
        import stat
        phases = ("task_cleanup_prepared", "task_cleanup_database_verified", "runtime_ready")
        step = getattr(self, "task_cleanup_journal_step", -1)
        if (step not in range(3) or phase != phases[step] or
                self.read_task_cleanup_runtime_journal() != self.task_cleanup_journal_raw):
            raise RuntimeError("task_cleanup_rebase_runtime_transition_invalid")
        if phase == "runtime_ready" and (getattr(self, "task_cleanup_runtime_ready", False) is not True or
                getattr(self, "task_cleanup_database_released", False) is not True):
            raise RuntimeError("task_cleanup_runtime_journal_activation_unverified")
        previous = self.task_cleanup_rebase_runtime_raw
        if step and self.read_task_rebase_runtime_audit() != previous:
            raise RuntimeError("task_cleanup_rebase_runtime_audit_changed")
        payload = dict(sequence=step, previous_sha256=hashlib.sha256(previous).hexdigest(), phase=phase,
            build_sha=self.build_sha, plan_sha=self.plan,
            original_runtime_journal_sha256=hashlib.sha256(self.task_cleanup_journal_raw).hexdigest(),
            original_tail_phase=self.task_cleanup_rebase_original_tail_phase,
            semantics="new_operation_not_repair_of_prior_receipt")
        expected = previous + (json.dumps(payload) + "\n").encode()
        if len(expected) > 65536:
            raise RuntimeError("task_cleanup_rebase_runtime_capacity_exceeded")
        flags = os.O_WRONLY | os.O_NOFOLLOW | (os.O_CREAT | os.O_EXCL if step == 0 else os.O_APPEND)
        fd = os.open(self.task_cleanup_rebase_runtime_path, flags, 0o600)
        with os.fdopen(fd, "wb") as file:
            info = os.fstat(file.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or
                    stat.S_IMODE(info.st_mode) != 0o600 or info.st_nlink != 1):
                raise RuntimeError("task_cleanup_rebase_runtime_untrusted")
            file.write(expected if step == 0 else expected[len(previous):]); file.flush(); os.fsync(file.fileno())
        if self.read_task_rebase_runtime_audit() != expected:
            raise RuntimeError("task_cleanup_rebase_runtime_readback_failed")
        self.task_cleanup_rebase_runtime_raw = expected
        if phase == "runtime_ready":
            # New runtime is actually verified. Append a NEW fact, never rewrite prior prepared/unknown entries.
            global_expected = self.task_cleanup_journal_raw + (json.dumps(dict(phase=phase,
                build_sha=self.build_sha, plan_sha=self.plan)) + "\n").encode()
            if len(global_expected) > 65536:
                raise RuntimeError("task_cleanup_runtime_journal_capacity_exceeded")
            self.journal(phase)
            if self.read_task_cleanup_runtime_journal() != global_expected:
                raise RuntimeError("task_cleanup_runtime_journal_readback_failed")
            self.task_cleanup_journal_raw = global_expected
        self.task_cleanup_journal_step += 1
        self.phase = phase

    def journal_task_cleanup(self, phase):
        if task_cleanup_audit_continuation(self) is not None:
            return self.journal_task_rebase_runtime(phase)
        phases = ("task_cleanup_prepared", "task_cleanup_database_verified", "runtime_ready")
        step = getattr(self, "task_cleanup_journal_step", -1)
        if (step not in range(len(phases)) or phase != phases[step] or
                self.read_task_cleanup_runtime_journal() != self.task_cleanup_journal_raw):
            raise RuntimeError("task_cleanup_runtime_journal_transition_invalid")
        if phase == "runtime_ready" and (getattr(self, "task_cleanup_runtime_ready", False) is not True or
                getattr(self, "task_cleanup_database_released", False) is not True):
            raise RuntimeError("task_cleanup_runtime_journal_activation_unverified")
        expected = self.task_cleanup_journal_raw + (json.dumps({"phase": phase,
            "build_sha": self.build_sha, "plan_sha": self.plan}) + "\n").encode()
        if len(expected) > 65536:
            raise RuntimeError("task_cleanup_runtime_journal_capacity_exceeded")
        self.journal(phase)
        if self.read_task_cleanup_runtime_journal() != expected:
            raise RuntimeError("task_cleanup_runtime_journal_readback_failed")
        self.task_cleanup_journal_raw = expected
        self.task_cleanup_journal_step += 1

    def stage(self):
        checked = self._panel("inspect")
        if any(checked["backup_tasks"].values()) or not all(checked["panel_methods"].values()):
            raise RuntimeError("account_release_baota_preflight_failed")
        self.baseline = {"node": bool(checked["after"]["writers"]["node"] and checked["after"]["node_listener"]),
                         "python": bool(checked["after"]["writers"]["python"])}
        if not self.baseline["node"]:
            raise RuntimeError("account_release_baseline_node_not_observed")
        self.stage_path, _ = self.parts["stage"]["stage_verified_account_runtime"](
            self.upload, self.build_sha, self.plan, self.archive_sha,
            self.parts["package"]["verify_account_archive"],
        )
        self.staged_manifest_sha = self.parts["install"]["sha256_file"](self.stage_path / "manifest.json")

    def stage_task_cleanup(self, *, completed=False):
        checked = self._panel("inspect")
        after = checked["after"]
        if (any(checked["backup_tasks"].values()) or not checked["panel_methods"].get("node_start") or
                not checked["panel_methods"].get("node_stop") or after["writers"] != {"node": 0 if completed else 3, "python": 1} or
                after["worker_processes"] != (0 if completed else 1) or after["node_listener"] is not (not completed)):
            raise RuntimeError("task_cleanup_stage_node_boundary_invalid")
        self.stage_path, result = self.parts["stage"]["stage_verified_account_runtime"](
            self.upload, self.build_sha, self.plan, self.archive_sha,
            self.parts["package"]["verify_node_only_archive"],
        )
        if result.get("runtime_scope") != "node_only":
            raise RuntimeError("task_cleanup_stage_scope_invalid")
        self.staged_manifest_sha = self.parts["install"]["sha256_file"](self.stage_path / "manifest.json")
        metadata = self.stage_path.stat()
        self.task_cleanup_stage_identity = (metadata.st_dev, metadata.st_ino)
        self.phase = "task_cleanup_node_staged"

    def prepare_task_cleanup_boundary(self, approved_python_hashes, python_identity):
        # Candidate is already verified by stage(); bind the collector to that
        # immutable manifest rather than accepting an arbitrary probe path.
        manifest = json.loads((self.stage_path / "manifest.json").read_text(encoding="utf-8"))
        sha = manifest.get("files", {}).get("backend/scripts/task-cleanup-node-only-probe.mjs", "")
        if manifest.get("build_sha") != self.build_sha or not re.fullmatch(r"[a-f0-9]{64}", sha):
            raise RuntimeError("task_cleanup_boundary_candidate_unbound")
        adapter = self.parts["task_boundary"]["NodeOnlyTaskCleanupBoundary"]
        self.task_cleanup_boundary = adapter(self.build_sha, self.claim_drain, self.parts["control"],
                                             approved_python_hashes, python_identity, sha)

    def prepare_dependencies_and_routes(self):
        self.parts["install"]["prepare_runtime_dependencies"](self.stage_path, self.build_sha, self.previous)
        self.parts["install"]["sha256_file"](self.site)
        self.parts["install"]["sha256_file"](self.inc)
        if self.site.read_text(encoding="utf-8").count("include " + str(self.inc) + ";") != 1:
            raise RuntimeError("account_release_nginx_include_not_managed")
        route_file = self.stage_path / "backend/config/route-catalog.json"
        routes = json.loads(route_file.read_text(encoding="utf-8"))["routes"]
        self.routes = render_account_spa_routes(routes)
        self.nginx("-t")

    def nginx(self, *args):
        result = subprocess.run([NGINX, *args], capture_output=True, timeout=30)
        if result.returncode:
            raise RuntimeError("account_release_nginx_check_failed")

    def quiesce(self):
        self.claim_drain.pause()
        self.claim_drain.drain()
        self._panel("quiesce", self.claim_drain.verify_final)
        self.assert_stopped()
        # Release only our own pause once the original writers are confirmed
        # stopped, while the original maintenance CLI still exists.
        self.claim_drain.resume_owned()

    def cleanup_task_cleanup(self):
        if getattr(self, "task_cleanup_runtime_ready", False) is not True or not self.task_cleanup_database_released:
            raise RuntimeError("task_cleanup_cleanup_runtime_not_verified")
        return self.parts["install"]["cleanup_task_cleanup_candidate"](self.stage_path, self.upload,
            self.build_sha, self.staged_manifest_sha, self.archive_sha, self.task_cleanup_stage_identity)

    def restore_unchanged_baseline(self):
        proof = r'''
import mysql from 'mysql2/promise';
const e=process.env, lock='scoutops:account-retirement:production';
if(e.DB_HOST!=='127.0.0.1'||e.DB_NAME!=='product_scout'||e.DB_USER!=='product_scout')process.exit(1);
const db=await mysql.createConnection({host:e.DB_HOST,port:Number(e.DB_PORT),database:e.DB_NAME,user:e.DB_USER,password:e.DB_PASSWORD});
try {
 const [[guard]]=await db.query('SELECT GET_LOCK(?,0) acquired',[lock]);
 if(Number(guard.acquired)!==1)throw new Error('fence');
 const [[state]]=await db.query(`SELECT (SELECT COUNT(*) FROM schema_migrations WHERE SUBSTRING(name,1,4) BETWEEN '0080' AND '0197') applied,
 (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' AND TABLE_NAME IN ('organizations','workspaces')) roots,
 (SELECT COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='cost_rule_approvals' AND COLUMN_NAME='approval_role') legacy_enum`);
 if(Number(state.applied)!==0||Number(state.roots)!==2||state.legacy_enum!=="enum('selection_manager','organization_admin')")throw new Error('cannot resume');
}finally{await db.end();}
'''
        result = subprocess.run([NODE, "--env-file=" + str(ROOT / "config/product_scout.env"),
                                 "--input-type=module", "-e", proof], cwd=str(ROOT / "backend"),
                                capture_output=True, timeout=30)
        if result.returncode:
            raise RuntimeError("account_release_legacy_resume_schema_not_verified")
        self._panel("resume_baseline")
        self.claim_drain.resume_owned()

    def assert_stopped(self):
        current = self._panel("inspect")
        if (any(current["after"]["writers"].values()) or current["after"]["node_listener"] or
                any(current["backup_tasks"].values())):
            raise RuntimeError("account_release_runtime_writers_reappeared")

    @contextlib.contextmanager
    def database_session(self, evidence_suffix=False, runtime_recovery=False):
        self.assert_stopped()
        backend = self.stage_path / "backend"
        modules = backend / "node_modules"
        if modules.exists() or modules.is_symlink():
            raise RuntimeError("account_release_candidate_node_modules_collision")
        modules.symlink_to(ROOT / "backend/node_modules", target_is_directory=True)
        import tempfile
        process = None
        specialized = evidence_suffix or runtime_recovery
        errors = tempfile.TemporaryFile() if specialized else None
        entry = "serve-account-production-evidence-suffix.mjs" if specialized else "serve-account-production-cutover.mjs"
        cli = (["--fenced-runtime-recovery" if runtime_recovery else "--fenced-evidence-suffix",
                self.plan, self.sealed_records] if specialized else ["--fenced-stdio"])
        try:
            process = subprocess.Popen([NODE, "--env-file=" + str(ROOT / "config/product_scout.env"),
                str(backend / "scripts" / entry), *cli],
                cwd=str(backend), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=errors if errors is not None else subprocess.DEVNULL)
            session = CutoverProcess(process, self.plan)
            session.receive("fenced", 30)
            modules.unlink()  # mysql2 is loaded; do not leave this link for installation.
            yield session
            session.command("release")
            if process.wait(timeout=30):
                raise RuntimeError("account_release_database_session_exit_failed")
        except Exception as exc:
            if errors is not None and process is not None and process.poll() is not None:
                errors.seek(0)
                reason = errors.read(8192).decode("utf8", "replace").strip()
                if re.fullmatch(r"(?:(?:account_|mysql57_|quote_|trend_|competitor_|migration_)[a-z0-9_]+|ER_[A-Z0-9_]+|ERR_[A-Z0-9_]+)", reason):
                    raise RuntimeError("account_release_evidence_suffix_child_" + reason) from exc
            raise
        finally:
            if errors is not None:
                errors.close()
            if modules.is_symlink():
                modules.unlink()
            if process is not None:
                process.stdin.close()
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=15)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()
                process.stdout.close()

    def install(self, database, fence):
        def proof():
            self.assert_stopped()
            fence()
        self.parts["install"]["install_fixed_runtime"](self.stage_path, self.build_sha, self.previous, database, proof)

    def preflight_task_cleanup_install(self, changes):
        boundary = getattr(self,"task_cleanup_boundary",None)
        if boundary is None or boundary.identity is None: raise RuntimeError("task_cleanup_install_preflight_stopped_boundary_required")
        options = {"live_owner":self.task_cleanup_live_owner} if getattr(self,"task_cleanup_purged_runtime",False) else {}
        return self.parts["install"]["preflight_task_cleanup_node_install"](self.stage_path,self.build_sha,changes,
            self.staged_manifest_sha,lambda:boundary.verify("after",boundary.identity),**options)

    def install_task_cleanup_node_only(self, database, changes, manifest_sha):
        # Never accept the legacy account session: it requires Python stopped.
        # The dedicated session must check the live boundary INLINE on its held
        # DB connection before every file replacement, without opening collect().
        boundary = getattr(self, "task_cleanup_boundary", None)
        if (boundary is None or boundary.identity is None or not self.claim_drain.pause_attempted or
                getattr(database, "kind", None) != "task_cleanup_node_only" or
                not callable(getattr(database, "task_cleanup_fence", None))):
            raise RuntimeError("task_cleanup_node_install_session_required")
        approved = getattr(self, "task_cleanup_approved_operation", None)
        if approved and task_cleanup_changes_sha(changes) != approved["moduleChangesSha256"]:
            raise RuntimeError("task_cleanup_approval_module_changes_changed")
        return self.parts["install"]["install_task_cleanup_node_only"](
            self.stage_path, self.build_sha, changes, manifest_sha,
            lambda: database.task_cleanup_fence(boundary.identity),
            **({"live_owner": self.task_cleanup_live_owner} if getattr(self,"task_cleanup_purged_runtime",False) else {}),
        )

    def verify_task_cleanup_approval(self, pristine_schema, schema_sha, changes, release_sha, approval_sha, fixed=False):
        boundary = getattr(self, "task_cleanup_boundary", None)
        if boundary is None or not re.fullmatch(r"[a-f0-9]{64}", approval_sha or ""):
            raise RuntimeError("task_cleanup_approval_explicit_binding_required")
        backend, entry = checked_task_cleanup_entry(self, fixed)
        if not fixed and self.parts["install"]["sha256_file"](ROOT / "config/release.env") != release_sha:
            raise RuntimeError("task_cleanup_approval_original_release_changed")
        identity = boundary.identity or {"python_identity": boundary.python_identity,
                                         "pause_owner": self.claim_drain.owner}
        binding = {"pristineSchema": pristine_schema, "expectedSchemaSha256": schema_sha,
            "identity": identity, "pythonHashes": boundary.hashes,
            "accountPlanSha": self.plan, "sealedRecords": self.sealed_records,
            "manifestSha256": self.staged_manifest_sha, "moduleChangesSha256": task_cleanup_changes_sha(changes),
            "releaseBeforeSha256": release_sha}
        rebase = getattr(self, "task_cleanup_rebase", False) and not fixed
        cli = ["--internal-check-approval", self.build_sha, approval_sha]
        if rebase:
            rebase_sha = getattr(self, "task_cleanup_rebase_approval_sha", None)
            if not re.fullmatch(r"[a-f0-9]{64}", rebase_sha or ""):
                raise RuntimeError("task_cleanup_rebase_approval_required")
            binding["rebaseOptions"] = self.task_cleanup_rebase_options
            cli = ["--internal-check-rebase-approval", self.build_sha, approval_sha, rebase_sha]
            cli = task_cleanup_dba_cli(self, cli, checking=True)
        completed = getattr(self, "task_cleanup_completed", False) is True and not fixed
        if completed:
            if rebase or not re.fullmatch(r"[a-f0-9]{64}", getattr(self, "task_cleanup_completed_approval_sha", "")):
                raise RuntimeError("task_cleanup_completed_approval_required")
            cli = ["--internal-check-completed-approval", self.build_sha, approval_sha, self.task_cleanup_completed_approval_sha]
        purged_runtime = getattr(self,"task_cleanup_purged_runtime",False) is True and not fixed
        if purged_runtime:
            if rebase or completed or not re.fullmatch(r"[a-f0-9]{64}",getattr(self,"task_cleanup_purged_runtime_approval_sha","")):
                raise RuntimeError("task_cleanup_purged_runtime_approval_required")
            cli=["--internal-check-purged-runtime-approval",self.build_sha,approval_sha,self.task_cleanup_purged_runtime_approval_sha]
        modules = backend / "node_modules"
        linked = False
        try:
            if not fixed:
                if modules.exists() or modules.is_symlink():
                    raise RuntimeError("task_cleanup_approval_dependency_collision")
                modules.symlink_to(ROOT / "backend/node_modules", target_is_directory=True)
                linked = True
            result = subprocess.run([NODE, str(entry), *cli],
                cwd=str(backend), input=json.dumps(binding) + "\n", capture_output=True,
                text=True, encoding="utf-8", timeout=30)
            if result.returncode:
                raise RuntimeError("task_cleanup_approval_readonly_precheck_failed")
            try:
                checked = json.loads(result.stdout)
            except (ValueError, TypeError):
                raise RuntimeError("task_cleanup_approval_precheck_invalid") from None
            if checked != {"status": "approval_verified", "build_sha": self.build_sha}:
                raise RuntimeError("task_cleanup_approval_precheck_invalid")
        finally:
            if linked:
                if not modules.is_symlink() or os.readlink(modules) != str(ROOT / "backend/node_modules"):
                    raise RuntimeError("task_cleanup_approval_dependency_link_changed")
                modules.unlink()
        self.task_cleanup_approved_operation = {"approval_sha": approval_sha,
            "moduleChangesSha256": binding["moduleChangesSha256"], "releaseBeforeSha256": release_sha,
            "expectedSchemaSha256": schema_sha}
        if purged_runtime:
            self.task_cleanup_approved_operation["purgedRuntimeApprovalSha256"] = self.task_cleanup_purged_runtime_approval_sha
        if completed:
            self.task_cleanup_approved_operation["completedApprovalSha256"] = self.task_cleanup_completed_approval_sha
        if rebase:
            self.task_cleanup_approved_operation.update(
                rebaseApprovalSha256=self.task_cleanup_rebase_approval_sha,
                rebaseOptions=json.loads(json.dumps(self.task_cleanup_rebase_options)))
            if getattr(self, "task_cleanup_dba_rebase", False) is True:
                self.task_cleanup_approved_operation["dbaApprovalSha256"] = self.task_cleanup_dba_approval_sha
        return checked

    @contextlib.contextmanager
    def task_cleanup_database_session(self, pristine_schema, schema_sha, *, approval_sha=None):
        self.task_cleanup_database_released = False
        boundary = getattr(self, "task_cleanup_boundary", None)
        if boundary is None or boundary.identity is None or not self.claim_drain.pause_attempted:
            raise RuntimeError("task_cleanup_session_owned_boundary_required")
        backend, entry = checked_task_cleanup_entry(self)
        approved = getattr(self, "task_cleanup_approved_operation", {})
        if approval_sha is not None and (approval_sha != approved.get("approval_sha") or
                schema_sha != approved.get("expectedSchemaSha256")):
            raise RuntimeError("task_cleanup_approval_precheck_required")
        cli = ["--internal-verify-stdio"] if approval_sha is None else [
            "--internal-approved-mutation-stdio", self.build_sha, approval_sha]
        rebase = approval_sha is not None and getattr(self, "task_cleanup_rebase", False)
        if rebase:
            if (approved.get("rebaseApprovalSha256") != getattr(self, "task_cleanup_rebase_approval_sha", None) or
                    not isinstance(approved.get("rebaseOptions"), dict) or
                    approved["rebaseOptions"] != getattr(self, "task_cleanup_rebase_options", None)):
                raise RuntimeError("task_cleanup_rebase_precheck_required")
            cli = ["--internal-approved-rebase-stdio", self.build_sha, approval_sha,
                   approved["rebaseApprovalSha256"]]
            cli = task_cleanup_dba_cli(self, cli, checking=False)
            if (getattr(self, "task_cleanup_dba_rebase", False) is True and
                    approved.get("dbaApprovalSha256") != self.task_cleanup_dba_approval_sha):
                raise RuntimeError("task_cleanup_dba_precheck_required")
        if approval_sha is not None and getattr(self, "task_cleanup_completed", False) is True:
            if rebase or approved.get("completedApprovalSha256") != getattr(self, "task_cleanup_completed_approval_sha", None):
                raise RuntimeError("task_cleanup_completed_precheck_required")
            cli = ["--internal-approved-completed-stdio", self.build_sha, approval_sha, approved["completedApprovalSha256"]]
        if approval_sha is not None and getattr(self,"task_cleanup_purged_runtime",False) is True:
            if rebase or approved.get("purgedRuntimeApprovalSha256") != getattr(self,"task_cleanup_purged_runtime_approval_sha",None):
                raise RuntimeError("task_cleanup_purged_runtime_precheck_required")
            cli=["--internal-approved-purged-runtime-stdio",self.build_sha,approval_sha,approved["purgedRuntimeApprovalSha256"]]
        modules = backend / "node_modules"
        if modules.exists() or modules.is_symlink():
            raise RuntimeError("task_cleanup_session_dependency_collision")
        modules.symlink_to(ROOT / "backend/node_modules", target_is_directory=True)
        modules_linked = True
        def unlink_owned_modules():
            if not modules.is_symlink() or os.readlink(modules) != str(ROOT / "backend/node_modules"):
                raise RuntimeError("task_cleanup_session_dependency_link_changed")
            modules.unlink()
        process = None
        stderr_log = None
        try:
            stderr_log = tempfile.TemporaryFile(dir=str(ROOT / "runtime/tmp"))
            process = subprocess.Popen([NODE, "--env-file=" + str(ROOT / "config/product_scout.env"),
                str(entry), *cli], cwd=str(backend), stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=stderr_log)
            binding = {"pristineSchema": pristine_schema, "expectedSchemaSha256": schema_sha,
                "identity": boundary.identity, "pythonHashes": boundary.hashes,
                "accountPlanSha": self.plan, "sealedRecords": self.sealed_records}
            if approval_sha is not None:
                binding.update(manifestSha256=self.staged_manifest_sha,
                    moduleChangesSha256=approved["moduleChangesSha256"],
                    releaseBeforeSha256=approved["releaseBeforeSha256"])
            if rebase:
                binding["rebaseOptions"] = approved["rebaseOptions"]
            process.stdin.write((json.dumps(binding) + "\n").encode())
            process.stdin.flush()
            session = TaskCleanupProcess(process, boundary.identity, stderr_log)
            # Complete historical/native ownership scan, not just lock acquisition.
            # EOF fails closed; the approved window is rechecked by the fence.
            session.receive("fenced", None)
            unlink_owned_modules()  # All static modules and mysql2 have loaded.
            modules_linked = False
            yield session
            session.command("release")
            session.receive("released", None)
            if process.wait(timeout=30):
                raise RuntimeError("task_cleanup_session_exit_failed")
            self.task_cleanup_database_released = True
        finally:
            try:
                if process is not None:
                    process.stdin.close()
                    if process.poll() is None:
                        process.terminate()
                        try:
                            process.wait(timeout=15)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            process.wait()
                    process.stdout.close()
                if modules_linked:
                    unlink_owned_modules()
            finally:
                if stderr_log is not None:
                    stderr_log.close()

    def complete_task_cleanup_node_identity(self, database, installed, original_release_sha):
        boundary = getattr(self, "task_cleanup_boundary", None)
        if (boundary is None or boundary.identity is None or not self.claim_drain.pause_attempted or
                getattr(database, "kind", None) != "task_cleanup_node_only" or
                installed.get("status") != "node_modules_installed" or installed.get("build_sha") != self.build_sha):
            raise RuntimeError("task_cleanup_identity_install_required")
        approved = getattr(self, "task_cleanup_approved_operation", None)
        if approved and original_release_sha != approved["releaseBeforeSha256"]:
            raise RuntimeError("task_cleanup_approval_original_release_changed")
        self.task_cleanup_node_identity = self.parts["install"]["complete_task_cleanup_node_identity"](
            self.stage_path, self.build_sha, self.staged_manifest_sha, original_release_sha,
            lambda: database.task_cleanup_fence(boundary.identity),
            **({"live_owner": self.task_cleanup_live_owner} if getattr(self,"task_cleanup_purged_runtime",False) else {}),
        )
        return self.task_cleanup_node_identity

    def activate_task_cleanup_node_only(self):
        identity = getattr(self, "task_cleanup_node_identity", {})
        if (identity.get("status") != "node_identity_installed" or identity.get("build_sha") != self.build_sha or
                getattr(self, "task_cleanup_database_released", False) is not True or
                self.parts["install"]["sha256_file"](ROOT / "config/release.env") != identity.get("release_sha256") or
                self.parts["install"]["task_cleanup_node_inventory"](self.stage_path, self.build_sha,
                    self.staged_manifest_sha, **({"live_owner":self.task_cleanup_live_owner} if getattr(self,"task_cleanup_purged_runtime",False) else {})) != identity.get("backend_inventory_sha256")):
            raise RuntimeError("task_cleanup_activation_identity_unverified")
        result = self._panel("activate_node_only")
        if result.get("account_routes_verified") is not True:
            raise RuntimeError("task_cleanup_activation_routes_unverified")
        # _panel's real adapter already checks fresh Worker heartbeats, same
        # Python and four-zero drain. Only then may this instance resume itself.
        self.claim_drain.resume_owned()
        self.task_cleanup_runtime_ready = True

    def reload_routes(self):
        previous = self.inc.read_bytes()
        self.inc.write_text(self.routes, encoding="utf-8")
        try:
            self.nginx("-t")
            self.nginx("-s", "reload")
        except Exception:
            self.inc.write_bytes(previous)
            raise

    def activate(self):
        result = self._panel("activate")
        if result.get("account_routes_verified") is not True:
            raise RuntimeError("account_release_node_scope_proof_missing")
        self.claim_drain.verify_active(self.build_sha)

    def cleanup(self):
        (self.stage_path / "manifest.json").unlink()
        self.stage_path.rmdir()
        self.upload.unlink()
