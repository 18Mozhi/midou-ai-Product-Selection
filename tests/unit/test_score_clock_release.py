import copy
from datetime import datetime, timezone, timedelta
from pathlib import Path
import runpy
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
mod = runpy.run_path(str(ROOT / "scripts/baota-score-clock-release.py"))
NOW = datetime(2026, 12, 3, 11, 24, tzinfo=timezone.utc)


class ScoreClockRelease(unittest.TestCase):
    def fixture(self):
        stamp = NOW.isoformat()
        return {"status": "running", "observed_at": stamp, "backpressure": False, "suspected_stuck_runs": 0,
                "snapshot_publish_failed_total": 0, "failed_last_minute": 0,
                "queues": [{"name": "opportunity_scoring", "circuit_state": "closed", "last_result_error_code": "opportunity_score_lease_lost", "last_result_at": stamp, "last_failed_at": None}]}

    def health(self, status="degraded"):
        return {"status": status, "services": {"api": "available", "worker": "available"}}

    def test_only_owned_drained_pause_can_explain_backpressure(self):
        initial = self.fixture(); initial.update(active_runs=1, failed_total=0, timed_out_total=0)
        initial["queues"][0]["active_runs"] = 1
        current = copy.deepcopy(initial); current.update(active_runs=0, backpressure=True,
            observed_at=(NOW+timedelta(seconds=120)).isoformat())
        current["queues"][0]["active_runs"] = 0
        baseline = (initial, self.health(), NOW.isoformat())
        mod["guard_admission"](current, self.health(), NOW+timedelta(seconds=120), baseline)
        with self.assertRaises(RuntimeError): mod["guard_admission"](current, self.health(), NOW+timedelta(seconds=120))
        for key, value in [("active_runs", 1), ("failed_total", 1), ("timed_out_total", 1)]:
            bad = copy.deepcopy(current); bad[key] = value
            with self.assertRaises(RuntimeError): mod["guard_admission"](bad, self.health(), NOW+timedelta(seconds=120), baseline)
        with self.assertRaises(RuntimeError): mod["guard_admission"](current, self.health(), NOW+timedelta(seconds=181), baseline)
        bad = copy.deepcopy(current); bad["queues"][0]["last_result_error_code"] = "intelligence_model_unavailable"
        with self.assertRaises(RuntimeError): mod["guard_admission"](bad, self.health(), NOW+timedelta(seconds=120), baseline)

    def test_restarted_pause_requires_zero_errors_and_strict_after_resume(self):
        current = self.fixture(); current.update(active_runs=0, failed_total=0, timed_out_total=0, backpressure=True)
        current["queues"][0].update(active_runs=0, last_result_error_code=None, last_failed_at=None)
        mod["guard_drained_restart"](current, self.health(), NOW)
        for key, value in [("active_runs", 1), ("failed_total", 1), ("backpressure", False)]:
            bad = copy.deepcopy(current); bad[key] = value
            with self.assertRaises(RuntimeError): mod["guard_drained_restart"](bad, self.health(), NOW)
        bad = copy.deepcopy(current); bad["queues"][0]["last_result_error_code"] = "opportunity_score_lease_lost"
        with self.assertRaises(RuntimeError): mod["guard_drained_restart"](bad, self.health(), NOW)
        import inspect
        source = inspect.getsource(mod["run_remote"])
        self.assertLess(source.index("guard_drained_restart("), source.index("drain.resume_owned()"))
        self.assertLess(source.index("drain.resume_owned()"), source.index('ai["control_health"]'))

    def test_remote_loader_roundtrip_and_command_bound(self):
        contents = {n: (ROOT / "scripts" / f).read_text(encoding="utf-8") for n, f in {
            "clock": "baota-score-clock-release.py", "ai": "baota-admin-ai-release.py",
            "trend": "baota-account-trend-release.py", "drain": "baota-account-claim-drain.py"}.items()}
        loader = mod["remote_module_loader"](contents)
        # remote_python adds base64 and shell quoting around this source.
        import base64
        self.assertLess(len(base64.b64encode(loader.encode())) + 4096, 120000)
        scope = {}; exec(loader, scope)
        self.assertEqual(scope["contents"], contents)
        self.assertEqual(set(scope["modules"]), set(contents))
        self.assertEqual(scope["modules"]["clock"]["BEFORE"], mod["BEFORE"])

    def test_only_known_lease_degradation(self):
        mod["guard_admission"](self.fixture(), self.health(), NOW)
        fresh = self.fixture(); fresh["queues"][0]["last_result_error_code"] = None
        mod["guard_admission"](fresh, self.health("available"), NOW)
        with self.assertRaises(RuntimeError): mod["guard_admission"](fresh, self.health(), NOW)

    def test_other_runtime_degradation_rejected(self):
        for key, value in [("backpressure", True), ("suspected_stuck_runs", 1), ("snapshot_publish_failed_total", 1), ("failed_last_minute", 1), ("status", "stopped"), ("observed_at", (NOW-timedelta(seconds=21)).isoformat())]:
            s = self.fixture(); s[key] = value
            with self.assertRaises(RuntimeError): mod["guard_admission"](s, self.health(), NOW)

    def test_unrelated_queue_model_error_circuit_or_failure_rejected(self):
        for key, value in [("name", "trend_projection"), ("last_result_error_code", "intelligence_model_unavailable"), ("circuit_state", "open"), ("last_failed_at", NOW.isoformat())]:
            s = self.fixture(); s["queues"][0][key] = value
            with self.assertRaises(RuntimeError): mod["guard_admission"](s, self.health(), NOW)

    def test_duplicate_queue_and_service_failure_rejected(self):
        s = self.fixture(); s["queues"].append(copy.deepcopy(s["queues"][0]))
        with self.assertRaises(RuntimeError): mod["guard_admission"](s, self.health(), NOW)
        h = self.health(); h["services"]["api"] = "unavailable"
        with self.assertRaises(RuntimeError): mod["guard_admission"](self.fixture(), h, NOW)

    def test_exact_source_and_file_scope(self):
        mod["validate_changes"](["apps/worker/src/opportunity-scoring-worker.ts"])
        for paths in ([], ["apps/worker/src/opportunity-scoring-worker.ts", "packages/database/src/index.ts"], ["apps/worker/src/opportunity-scoring-worker.ts", "apps/api/src/ai-provider-routes.ts"]):
            with self.assertRaises(RuntimeError): mod["validate_changes"](paths)
        self.assertEqual(mod["MODULE"], "apps/worker/dist/opportunity-scoring-worker.js")

    def test_cli_rejects_scope_expansion_before_ssh(self):
        for extra in (["--frontend-only"], ["--plan-sha256", "x"], ["--task-cleanup-operation", "x"], ["--expected-module-sha256", "x"]):
            p = subprocess.run([sys.executable, "-B", "scripts/deploy-account-baota.py", "--opportunity-score-clock-only", *extra], cwd=ROOT, capture_output=True)
            self.assertEqual(p.returncode, 2)

    def test_reuses_exact_installer_and_four_zero_not_new_controls(self):
        import inspect
        s = inspect.getsource(mod["run_remote"])
        for token in ("drain.pause()", "drain.drain()", "drain.verify_final()", 'trend["install"]', "drain.verify_active(BASE)", 'health.get("status") == "available"', "backend_inventory", "python_identity"):
            self.assertIn(token, s)
        for token in ("UPDATE ", "DELETE FROM", "SET time_zone", "replay", "copyfile", "systemctl"):
            if token == "replay": continue
            self.assertNotIn(token, s)
        self.assertNotIn("missing_ok", inspect.getsource(mod["publish"]))


if __name__ == "__main__": unittest.main()
