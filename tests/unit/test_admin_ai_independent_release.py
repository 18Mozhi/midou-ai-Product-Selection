import base64
from datetime import datetime, timezone, timedelta
import importlib.util
import json
from pathlib import Path
import tempfile
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("admin_ai_release", ROOT/"scripts/baota-admin-ai-release.py")
ai = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ai)

class AdminAiReleaseTests(unittest.TestCase):
    def fixture(self):
        before = {"fixture-"+str(i)+".js": "a"*64 for i in range(120)}
        for name in ai.NODE_FILES-ai.NEW_NODE_FILES:
            before[name] = "b"*64
        body = b"fixture compiled module"
        files = {name:{"before":before.get(name),"after":ai.sha(body),"content":base64.b64encode(body).decode()} for name in ai.NODE_FILES}
        front = b"fixture frontend"
        return {"protocol":"admin-ai-independent-v1","build_sha":"c"*40,"runtime_base":ai.BASE,"files":files,"backend_before":before,"frontend":base64.b64encode(front).decode(),"frontend_sha256":ai.sha(front),"frontend_before_sha256":"d"*64,"source_proof":{"ai_feature":ai.FEATURE,"node_sources":list(ai.SOURCES),"frontend_mode":"Vue island preserving current deployed SPA","model_admission":{"before_function":"function productionModelAdmission() {return false;}","after_function":"function productionModelAdmission() {return true;}","outside_sha256":"e"*64}}}

    def snapshot(self):
        now = datetime.now(timezone.utc)
        return {"observed_at":now.isoformat(),"status":"running","backpressure":False,"suspected_stuck_runs":0,"snapshot_publish_failed_total":0,"failed_last_minute":6,"queues":[{"name":"trend_projection","last_failed_at":now.isoformat(),"last_result_error_code":"intelligence_model_unavailable","circuit_state":"closed"},{"name":"collection_tasks","last_failed_at":None,"circuit_state":"closed"}]}

    def test_only_observed_model_failure_is_permitted(self):
        self.assertTrue(ai.guard_model_health(self.snapshot()))
        for change in [{"backpressure":True},{"suspected_stuck_runs":1},{"snapshot_publish_failed_total":1},{"failed_last_minute":True},{"observed_at":(datetime.now(timezone.utc)-timedelta(seconds=30)).isoformat()}]:
            with self.subTest(change=change), self.assertRaises(RuntimeError):
                ai.guard_model_health({**self.snapshot(),**change})

    def test_unrelated_failure_or_circuit_is_never_waived(self):
        for name,code in [("collection_tasks","intelligence_model_unavailable"),("trend_projection","mysql_deadlock"),("trend_projection","unknown")]:
            s=self.snapshot();s["queues"][0].update(name=name,last_result_error_code=code)
            with self.assertRaises(RuntimeError):ai.guard_model_health(s)
        s=self.snapshot();s["queues"][1]["circuit_state"]="open"
        with self.assertRaises(RuntimeError):ai.guard_model_health(s)

    def test_explicit_package_allows_exact_AI_files_only(self):
        p=self.fixture();self.assertEqual(len(ai.validate_package(p)["files"]),17)
        for mutate in [lambda p:p.update(action="purge"),lambda p:p["files"].update({"apps/worker/dist/queue-scheduler.js":next(iter(p["files"].values()))}),lambda p:p.update(runtime_base="e"*40),lambda p:p["source_proof"].update(action="execute")]:
            p=self.fixture();mutate(p)
            with self.assertRaises(RuntimeError):ai.validate_package(p)

    def test_already_installed_new_file_is_not_restarted_or_overwritten(self):
        p=self.fixture();name=next(iter(ai.NEW_NODE_FILES));p["backend_before"][name]="e"*64;p["files"][name]["before"]="e"*64
        with self.assertRaisesRegex(RuntimeError,"prior_install"):ai.validate_package(p)

    def test_tampered_payload_does_not_install(self):
        p=self.fixture();next(iter(p["files"].values()))["content"]=base64.b64encode(b"wrong").decode()
        with self.assertRaises(RuntimeError):ai.validate_package(p)

    def test_actual_file_plan_rejects_any_non_model_function_byte_change(self):
        original=b'const leaseSQL="SELECT immutable";\nfunction productionModelAdmission() { const endpoint=new URL(loadRuntimeConfig().ai.baseUrl); return modelConnectivityAdmission(()=>Boolean(endpoint)); }\nexport const preserved=7;\n'
        raw=subprocess.check_output(["node","scripts/build-admin-ai-model-admission-overlay.mjs"],cwd=ROOT,input=json.dumps({"original":base64.b64encode(original).decode()}).encode())
        overlay=json.loads(raw)
        with tempfile.TemporaryDirectory(prefix="scoutops-admin-ai-native-unit-") as temporary:
            root=Path(temporary);backend=root/"backend";backend.mkdir()
            for i in range(120):
                (backend/("fixture-"+str(i)+".js")).write_bytes(b"baseline")
            for name in ai.NODE_FILES-ai.NEW_NODE_FILES:
                p=backend/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_bytes(original if name.endswith("collection-task-state-machine.js") else b"old module")
            p=self.fixture();p["backend_before"]=ai.backend_inventory(root)
            for name,r in p["files"].items():r["before"]=p["backend_before"].get(name)
            name="apps/worker/dist/collection-task-state-machine.js"
            p["files"][name]["content"]=overlay["content"];p["files"][name]["after"]=ai.sha(base64.b64decode(overlay["content"]))
            p["source_proof"]["model_admission"]=overlay["proof"]
            read=lambda path,limit:path.read_bytes()
            plan,protected=ai.prepare_admin_ai(root,p,read)
            self.assertEqual(len(plan),17);self.assertFalse(protected)
            changed=base64.b64decode(overlay["content"]).replace(b"SELECT immutable",b"SELECT changed")
            p["files"][name]["content"]=base64.b64encode(changed).decode();p["files"][name]["after"]=ai.sha(changed)
            with self.assertRaisesRegex(RuntimeError,"unrelated_bytes_changed"):ai.prepare_admin_ai(root,p,read)

    def test_deployment_entry_remains_explicit_and_mutually_exclusive(self):
        source=(ROOT/"scripts/deploy-account-baota.py").read_text(encoding="utf-8")
        self.assertIn('action.add_argument("--ai-settings-independent"',source)
        self.assertIn('args.task_cleanup_operation_sha256',source)
        self.assertIn('AI settings independent release accepts no migration',source)
        self.assertNotIn('ai_settings_independent', (ROOT/"scripts/baota-account-release-coordinator.py").read_text(encoding="utf-8"))

    def test_real_CLI_rejects_migration_arguments_before_any_connection(self):
        result=subprocess.run([sys.executable,"-B",str(ROOT/"scripts/deploy-account-baota.py"),"--ai-settings-independent","--plan-sha256","f"*64],cwd=ROOT,capture_output=True,text=True)
        self.assertEqual(result.returncode,2)
        self.assertIn("accepts no migration",result.stderr)

    def test_original_full_publication_health_gate_unchanged(self):
        source=(ROOT/"scripts/deploy-baota.py").read_text(encoding="utf-8")
        self.assertIn('available_status == "available"',source)
        self.assertNotIn('admin_ai',source)

    def test_panel_Python_compatibility_and_cleanup_cover_module_loading_failure(self):
        source=(ROOT/"scripts/baota-admin-ai-release.py").read_text(encoding="utf-8")
        self.assertNotIn(".removesuffix(",source)
        with tempfile.TemporaryDirectory(prefix="scoutops-ai-module-load-unit-") as temporary:
            upload=Path(temporary)/"owned-upload.json";upload.write_bytes(b"owned fixture")
            rendered=ai.remote_source({"ai":"raise RuntimeError('fixture_module_load_failure')"},str(upload),ai.sha(upload.read_bytes()))
            result=subprocess.run([sys.executable,"-B","-c",rendered],capture_output=True,text=True)
            self.assertNotEqual(result.returncode,0)
            self.assertIn("fixture_module_load_failure",result.stderr)
            self.assertFalse(upload.exists())

    def test_generated_remote_dispatch_is_python_and_not_package_controlled(self):
        source=(ROOT/"scripts/baota-admin-ai-release.py").read_text(encoding="utf-8")
        self.assertIn('no_migration_or_task_purge',source)
        self.assertNotIn('db.query(',source)
        self.assertNotIn('"python", "ai选品-python"',source)
        self.assertIn('BaselineClaimDrain',source)
        self.assertIn('drain.verify_final()',source)
        self.assertIn('drain.verify_active(BASE)',source)
        rendered=ai.remote_source({},ai.ROOT+'/runtime/tmp/fixture.json','f'*64)
        compile(rendered,'actual_remote_dispatch','exec')

    def test_resume_is_frontend_only_and_requires_exact_owner_and_full_inventory(self):
        import inspect
        source=inspect.getsource(ai.finish_remote)
        self.assertNotIn('trend["install"]',source)
        self.assertLess(source.index('sys.path[:0]'),source.index('import public'))
        self.assertNotIn('restart_project.py',source)
        self.assertNotIn('subprocess.run(',source)
        self.assertIn('backend_inventory(root)!=expected',source)
        self.assertIn('status["maintenanceId"]!=drain.owner',source)
        self.assertLess(source.index('drain.resume_owned()'),source.index('control_health(root,BASE)'))
        self.assertIn('drain.drain();drain.verify_final()',source)
        self.assertIn('python_before != record["python_identity"]',source)
        with self.assertRaises((RuntimeError,KeyError)):ai.validate_interruption({})

    def test_resume_receipt_rejects_incomplete_drain_or_wrong_original_hash(self):
        p=self.fixture()
        record={"source_sha":p["build_sha"],"owner":"12345678-1234-1234-1234-123456789012","backend_before":p["backend_before"],
                "frontend_before_sha256":"d"*64,"release_sha256":"e"*64,"python_identity":[{"pid":123,"start_ticks":456}],
                "node":{"modules":{n:{"previous":x["before"],"installed":x["after"]} for n,x in p["files"].items()},"status":True,"admin_ai_source":p["build_sha"],"runtime_base_sha":ai.BASE},
                "samples":[{"counts":{n:0 for n in ("in_flight","scheduler_leases","profile_leases","browser_leased","business_leases","worker_active","intelligence_active")}} for _ in range(5)]}
        self.assertEqual(len(ai.validate_interruption(record)),len(p["backend_before"])+6)
        record["samples"][-1]["counts"]["worker_active"]=1
        with self.assertRaisesRegex(RuntimeError,"drain_unproven"):ai.validate_interruption(record)
        record["samples"][-1]["counts"]["worker_active"]=0
        next(iter(record["node"]["modules"].values()))["previous"]="f"*64
        with self.assertRaisesRegex(RuntimeError,"module_invalid"):ai.validate_interruption(record)

    def test_resume_matches_observed_API_child_not_supervisor_wrapper(self):
        root=Path("/www/wwwroot/project")
        self.assertTrue(ai.node_command_matches("api",root,root/"backend",[b"node",str(root/"backend/apps/api/dist/server.js").encode()]))
        self.assertTrue(ai.node_command_matches("worker",root,root/"backend",[b"node",b"apps/worker/dist/index.js"]))
        self.assertFalse(ai.node_command_matches("api",root,root/"backend",[b"node",b"apps/backend/dist/server.js"]))
        self.assertFalse(ai.node_command_matches("api",root,root/"python",[b"apps/api/dist/server.js"]))

    def test_initial_publish_resumes_owned_maintenance_before_frontend_health(self):
        import inspect
        source=inspect.getsource(ai.run_remote)
        self.assertLess(source.index('drain.resume_owned()'),source.index('frontend_receipt ='))
        self.assertIn('snapshot.get("backpressure") is not False',inspect.getsource(ai.guard_model_health))

if __name__ == "__main__": unittest.main()
