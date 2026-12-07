"""Acknowledged-purge runtime-only path: no SSH/DB/service or deletion in tests."""
import io,pathlib,runpy,subprocess,sys,types,unittest
ROOT=pathlib.Path(__file__).parents[2]
C=runpy.run_path(str(ROOT/'scripts/baota-account-release-coordinator.py'))
B=runpy.run_path(str(ROOT/'tests/unit/test_baota_account_task_cleanup_release.py'))
class Steps(B['Steps']):
    task_cleanup_purged_runtime=True
    def __init__(self,fault=None):
        super().__init__(fault)
        self.task_cleanup_boundary=types.SimpleNamespace(adopt_stopped=lambda *a:self.event('adopt_four_stopped'))
    def verify_purged_runtime(self):self.event('purged_readonly');return dict(executed_statements=0,executed_dml=0,execution_tables_empty=9)
class Tests(unittest.TestCase):
    def run_steps(self,s):return C['coordinate_purged_task_runtime_release'](s,{},'c'*64,{},'e'*64,'d'*64,'owner','f'*64)
    def test_runtime_only_path_cannot_call_original_purge_or_ddl(self):
        s=Steps();result=self.run_steps(s)
        self.assertEqual(s.events,['approval_precheck','adopt_four_stopped','install_preflight','baseline_journal','task_cleanup_prepared','lock','purged_readonly','install_intent','install','identity','retained','unlock','task_cleanup_database_verified','approval_fixed','activate_own_resume','runtime_ready'])
        self.assertEqual(result['execution_dml_run'],0);self.assertEqual(result['migration_statements_run'],0)
        self.assertFalse(result['collection_management_complete'])
    def test_every_failure_keeps_new_operation_unaccepted_and_never_redeletes(self):
        for fault in ['install_preflight','purged_readonly','install','identity','retained','approval_fixed']:
            s=Steps(fault)
            with self.assertRaisesRegex(RuntimeError,fault):self.run_steps(s)
            self.assertNotIn('purge',s.events);self.assertNotIn('compatibility',s.events);self.assertNotIn('activate_own_resume',s.events)
    def test_mixed_actions_denied_before_any_effect(self):
        for name in ['task_cleanup_completed','task_cleanup_rebase']:
            s=Steps();setattr(s,name,True)
            with self.assertRaisesRegex(RuntimeError,'explicit_action'):self.run_steps(s)
            self.assertEqual(s.events,[])
    def test_child_proof_requires_zero_ddl_zero_dml_and_nine_empty_tables(self):
        child=C['TaskCleanupProcess'](types.SimpleNamespace(stdin=io.BytesIO()),{});sent=[];child.command=sent.append
        for value in [{},dict(executed_statements=0,executed_dml=1,execution_tables_empty=9),dict(executed_statements=0,executed_dml=0,execution_tables_empty=8)]:
            child.receive=lambda *a:value
            with self.assertRaisesRegex(RuntimeError,'receipt_unverified'):child.verify_purged_runtime()
        child.receive=lambda *a:dict(executed_statements=0,executed_dml=0,execution_tables_empty=9)
        self.assertEqual(child.verify_purged_runtime()['execution_tables_empty'],9)
    def test_public_cli_rejects_missing_and_cross_action_bindings_before_credentials(self):
        for args in [['--task-cleanup-purged-runtime-node-only'],['--task-cleanup-purged-runtime-node-only','--task-cleanup-completed-node-only'],['--task-cleanup-node-only','--task-cleanup-purged-runtime-receipt-templates','file']]:
            p=subprocess.run([sys.executable,'-B',str(ROOT/'scripts/deploy-account-baota.py'),*args],capture_output=True,text=True)
            self.assertEqual(p.returncode,2);self.assertNotIn('Windows credential',p.stderr)
if __name__=='__main__':unittest.main()
