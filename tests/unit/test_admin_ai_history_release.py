import copy
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import runpy
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
H = runpy.run_path(str(ROOT / "scripts/baota-admin-ai-history-release.py"))


class ExactHistoryRelease(unittest.TestCase):
    def snapshot(self):
        return {"observed_at":"2026-12-03T06:00:00Z", "status":"running", "backpressure":False,
            "suspected_stuck_runs":0, "snapshot_publish_failed_total":0,
            "queues":[{"name":"trend_projection", "circuit_state":"open",
                "last_failed_at":"2026-12-03T05:59:58Z",
                "last_error":"Unknown column 'o.organization_id' in 'field list'"}]}

    def guard(self, snapshot):
        return H["guard_repair_baseline"](snapshot, datetime(2026,12,3,6,0,2,tzinfo=timezone.utc))

    def test_only_exact_approved_failure_passes_before_repair(self):
        self.guard(self.snapshot())
        for field,value in [("backpressure",True),("status","paused"),("suspected_stuck_runs",1),
                            ("snapshot_publish_failed_total",1),("observed_at","2026-12-03T05:00:00Z")]:
            data=self.snapshot();data[field]=value
            with self.assertRaises(RuntimeError):self.guard(data)
        for value in ["Unknown column 'x.account_id'", "intelligence_model_unavailable",None]:
            data=self.snapshot();data["queues"][0]["last_error"]=value
            with self.assertRaises(RuntimeError):self.guard(data)

    def test_other_queue_failure_never_waived(self):
        data=self.snapshot();other=copy.deepcopy(data["queues"][0]);other["name"]="opportunity_scoring"
        data["queues"].append(other)
        with self.assertRaises(RuntimeError):self.guard(data)

    def test_module_plan_rejects_expansion_and_backend_drift(self):
        with tempfile.TemporaryDirectory(prefix="scoutops-ai-history-unit-") as tmp:
            root=Path(tmp);before=b"before";after=b"after"
            inventory={name:H["sha"](before) for name in H["FILES"]}
            package={"backend_before":inventory, "files":{name:{"before":H["sha"](before),
                "after":H["sha"](after),"content":H["base64"].b64encode(after).decode()} for name in H["FILES"]}}
            for name in H["FILES"]:
                path=root/"backend"/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(before)
            receipt=root/"runtime/verification/admin-ai-release-f3e7546450360d71c30dc5f883e05cdd9b95a4ed.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text(json.dumps({"node":{"modules":{n:{"installed":d} for n,d in inventory.items()}}}))
            ai={"backend_inventory":lambda _:dict(inventory)}
            with patch.dict(H["TREND_BEFORE"],{},clear=True):
                replacements,_=H["prepare"](root,package,lambda path,_:path.read_bytes(),ai)
                self.assertEqual(len(replacements),5)
                for operation in ("extra_module","wrong_digest","drift"):
                    bad=copy.deepcopy(package)
                    if operation=="extra_module":bad["files"]["apps/worker/dist/index.js"]={}
                    if operation=="wrong_digest":next(iter(bad["files"].values()))["after"]="0"*64
                    if operation=="drift":bad["backend_before"]={}
                    with self.assertRaises(RuntimeError):H["prepare"](root,bad,lambda path,_:path.read_bytes(),ai)

    def test_strict_post_health_and_exact_restart_are_not_overridden(self):
        src=(ROOT/"scripts/baota-admin-ai-history-release.py").read_text(encoding="utf-8")
        self.assertIn('ai["control_health"](root, BASE)',src)
        self.assertNotIn('ai["control_health"] =',src)
        self.assertNotIn('ai["guard_model_health"] =',src)
        self.assertIn('pre_repair_available=before_repair_available',src)
        self.assertIn('drain.resume_owned(); drain.verify_active(BASE)',src)
        self.assertIn('os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW',src)
        self.assertIn('lock.stat().st_ino == lock_id',src)
        installer=(ROOT/"scripts/baota-account-trend-release.py").read_text(encoding="utf-8")
        self.assertEqual(installer.count('ready(local, before_repair=True)'),1)
        self.assertIn('ready(local) and ready(domain)',installer)

    def test_pre_repair_hook_never_leaks_into_other_publishers(self):
        import ast
        tree=ast.parse((ROOT/"scripts/baota-account-trend-release.py").read_text(encoding="utf-8"))
        for function in [n for n in tree.body if isinstance(n,ast.FunctionDef)]:
            if function.name != "install":
                self.assertNotIn("pre_repair_available", {n.id for n in ast.walk(function) if isinstance(n,ast.Name)})

    def test_coordinator_action_is_exclusive_and_has_no_resume(self):
        import subprocess,sys
        entry=ROOT/"scripts/deploy-account-baota.py"
        for extra in (["--execute"],["--ai-settings-route-only"],["--ai-settings-resume-receipt","x"]):
            result=subprocess.run([sys.executable,"-B",str(entry),"--ai-settings-history",*extra],capture_output=True)
            self.assertEqual(result.returncode,2)


if __name__ == "__main__":unittest.main()
