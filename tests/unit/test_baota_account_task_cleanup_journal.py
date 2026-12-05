import contextlib
import hashlib
import json
import os
import pathlib
import runpy
import stat
import tempfile
import types
import unittest
from unittest.mock import patch


SCRIPTS = pathlib.Path(__file__).parents[2] / "scripts"
COORD = runpy.run_path(os.environ.get("SCOUTOPS_TASK_COORDINATOR_SOURCE", str(SCRIPTS / "baota-account-release-coordinator.py")))
OLD, NEW, PLAN = "1" * 40, "2" * 40, "3" * 64


def line(phase="runtime_ready", build=OLD, plan=PLAN):
    return (json.dumps({"phase": phase, "build_sha": build, "plan_sha": plan}) + "\n").encode()


class TaskCleanupJournalTest(unittest.TestCase):
    @contextlib.contextmanager
    def fixture(self, raw=None, metadata=None):
        with tempfile.TemporaryDirectory(prefix="scoutops-task-journal-") as d:
            root = pathlib.Path(d).resolve()
            path = root / "config/account-release-state.json"
            path.parent.mkdir()
            original = line("runtime_installed") + line() if raw is None else raw
            path.write_bytes(original)
            path.chmod(0o600)
            real_fstat = os.fstat

            def fstat(fd):
                value = real_fstat(fd)
                fields = {k: getattr(value, k) for k in ("st_mode", "st_uid", "st_nlink", "st_size")}
                # Windows cannot model POSIX ownership/mode or O_NOFOLLOW.
                # Only those metadata/flag surfaces are adapted; reads, exact
                # bytes, hard links, appends, fsync and readback remain real.
                if os.name == "nt":
                    fields.update(st_mode=stat.S_IFREG | 0o600, st_uid=0)
                fields.update(metadata or {})
                return types.SimpleNamespace(**fields)

            adapter = types.SimpleNamespace(**{k: getattr(os, k) for k in dir(os) if not k.startswith("__")})
            adapter.geteuid = getattr(os, "geteuid", lambda: 0)
            adapter.O_NOFOLLOW = getattr(os, "O_NOFOLLOW", 0)
            adapter.O_NONBLOCK = getattr(os, "O_NONBLOCK", 0)
            adapter.fstat = fstat
            cls = COORD["BaoTaRelease"]
            obj = cls.__new__(cls)
            obj.log, obj.previous, obj.build_sha, obj.plan = path, OLD, NEW, PLAN
            obj.phase = "before_stage"
            with patch.dict(cls.read_task_cleanup_runtime_journal.__globals__, ROOT=root, os=adapter):
                yield obj, path, original

    def test_real_append_preserves_history_and_only_activated_node_can_be_ready(self):
        with self.fixture() as (obj, path, original):
            obj.verify_task_cleanup_baseline_journal()
            self.assertEqual(path.read_bytes(), original)
            obj.phase = "task_cleanup_node_staged"
            obj.verify_task_cleanup_baseline_journal()
            obj.journal_task_cleanup("task_cleanup_prepared")
            obj.journal_task_cleanup("task_cleanup_database_verified")
            before = path.read_bytes()
            with self.assertRaisesRegex(RuntimeError, "activation_unverified"):
                obj.journal_task_cleanup("runtime_ready")
            self.assertEqual(path.read_bytes(), before)
            obj.task_cleanup_runtime_ready = obj.task_cleanup_database_released = True
            obj.journal_task_cleanup("runtime_ready")
            self.assertEqual(path.read_bytes(), original + b"".join(line(p, NEW) for p in (
                "task_cleanup_prepared", "task_cleanup_database_verified", "runtime_ready")))
            self.assertEqual(json.loads(path.read_bytes().splitlines()[-1]),
                {"phase": "runtime_ready", "build_sha": NEW, "plan_sha": PLAN})
            with self.assertRaisesRegex(RuntimeError, "transition_invalid"):
                obj.journal_task_cleanup("runtime_ready")

    def test_wrong_incomplete_partial_or_unknown_baseline_never_changes_bytes(self):
        cases = [b"", line()[:-1], b"not json\n", line("task_cleanup_prepared"),
            line(build=NEW), line(plan="4" * 64), b'{"phase":"runtime_ready"}\n',
            (json.dumps({"phase": "runtime_ready", "build_sha": OLD, "plan_sha": PLAN, "grant": True}) + "\n").encode()]
        for raw in cases:
            with self.subTest(raw=raw), self.fixture(raw=raw) as (obj, path, original):
                with self.assertRaises((RuntimeError, FileNotFoundError)):
                    obj.verify_task_cleanup_baseline_journal()
                self.assertEqual(path.read_bytes(), original)

    def test_owner_mode_link_count_and_bound_path_are_not_waived(self):
        for metadata in ({"st_uid": 999999}, {"st_mode": stat.S_IFREG | 0o640}, {"st_nlink": 2}):
            with self.subTest(metadata=metadata), self.fixture(metadata=metadata) as (obj, path, original):
                with self.assertRaisesRegex(RuntimeError, "untrusted"):
                    obj.verify_task_cleanup_baseline_journal()
                self.assertEqual(path.read_bytes(), original)
        with self.fixture() as (obj, path, original):
            obj.log = path.parent / "other.json"
            with self.assertRaisesRegex(RuntimeError, "path_invalid"):
                obj.verify_task_cleanup_baseline_journal()
            self.assertEqual(path.read_bytes(), original)

    def test_drift_is_not_adopted_and_transition_cannot_skip_stages(self):
        with self.fixture() as (obj, path, original):
            obj.verify_task_cleanup_baseline_journal()
            path.write_bytes(original + line())
            with self.assertRaisesRegex(RuntimeError, "changed"):
                obj.verify_task_cleanup_baseline_journal()
            with self.assertRaisesRegex(RuntimeError, "transition_invalid"):
                obj.journal_task_cleanup("task_cleanup_prepared")
            self.assertEqual(path.read_bytes(), original + line())
        with self.fixture() as (obj, path, original):
            obj.verify_task_cleanup_baseline_journal()
            obj.task_cleanup_runtime_ready = obj.task_cleanup_database_released = True
            with self.assertRaisesRegex(RuntimeError, "transition_invalid"):
                obj.journal_task_cleanup("runtime_ready")
            self.assertEqual(path.read_bytes(), original)

    def test_partial_new_run_cannot_be_readopted_as_the_old_runtime(self):
        with self.fixture() as (obj, path, original):
            obj.verify_task_cleanup_baseline_journal()
            obj.journal_task_cleanup("task_cleanup_prepared")
            before = path.read_bytes()
            with self.assertRaisesRegex(RuntimeError, "baseline_runtime_not_ready"):
                obj.verify_task_cleanup_baseline_journal()
            self.assertEqual(path.read_bytes(), before)

    def test_rebase_retains_unresolved_global_history_until_new_runtime_is_verified(self):
        raw = line() + line("task_cleanup_prepared", build="a" * 40)
        with self.fixture(raw=raw) as (obj, path, original):
            obj.task_cleanup_rebase = True
            obj.task_cleanup_rebase_options = {"expectedRuntimeJournalSha256": hashlib.sha256(original).hexdigest()}
            obj.verify_task_cleanup_baseline_journal()
            self.assertEqual(obj.phase, "task_rebase_baseline_retained")
            self.assertFalse(obj.task_cleanup_rebase_runtime_path.exists())
            obj.journal_task_cleanup("task_cleanup_prepared")
            obj.journal_task_cleanup("task_cleanup_database_verified")
            self.assertEqual(path.read_bytes(), original)
            with self.assertRaisesRegex(RuntimeError, "activation_unverified"):
                obj.journal_task_cleanup("runtime_ready")
            self.assertEqual(path.read_bytes(), original)
            obj.task_cleanup_runtime_ready = obj.task_cleanup_database_released = True
            obj.journal_task_cleanup("runtime_ready")
            self.assertEqual(path.read_bytes(), original + line("runtime_ready", NEW))
            lines = obj.task_cleanup_rebase_runtime_path.read_bytes().splitlines(keepends=True)
            self.assertEqual(len(lines), 3)
            for i, value in enumerate(lines):
                record = json.loads(value)
                self.assertEqual(record["sequence"], i)
                self.assertEqual(record["previous_sha256"], hashlib.sha256(b"".join(lines[:i])).hexdigest())
                self.assertEqual(record["original_runtime_journal_sha256"], hashlib.sha256(original).hexdigest())
                self.assertEqual(record["original_tail_phase"], "task_cleanup_prepared")

    def test_rebase_missing_or_wrong_global_pin_creates_no_new_runtime_audit(self):
        for pin in (None, "0" * 64):
            with self.fixture(raw=line("task_cleanup_prepared")) as (obj, path, original):
                obj.task_cleanup_rebase = True
                obj.task_cleanup_rebase_options = {"expectedRuntimeJournalSha256": pin}
                with self.assertRaisesRegex(RuntimeError, "runtime_journal_changed"):
                    obj.verify_task_cleanup_baseline_journal()
                self.assertEqual(path.read_bytes(), original)
                self.assertFalse((path.parent / ("task-rebase-" + NEW + "-runtime.jsonl")).exists())

    def test_rebase_new_runtime_audit_cannot_be_reused_or_changed(self):
        with self.fixture(raw=line("task_cleanup_prepared")) as (obj, path, original):
            obj.task_cleanup_rebase = True
            obj.task_cleanup_rebase_options = {"expectedRuntimeJournalSha256": hashlib.sha256(original).hexdigest()}
            obj.verify_task_cleanup_baseline_journal(); obj.journal_task_cleanup("task_cleanup_prepared")
            obj.task_cleanup_rebase_runtime_path.write_bytes(b"changed\n")
            with self.assertRaisesRegex(RuntimeError, "audit_changed"):
                obj.journal_task_cleanup("task_cleanup_database_verified")
            self.assertEqual(path.read_bytes(), original)


if __name__ == "__main__":
    unittest.main()
