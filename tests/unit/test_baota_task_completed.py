"""Local completed-DDL coordination tests; no credentials, SSH, DB or service actions."""
import copy, io, pathlib, runpy, subprocess, sys, types, unittest
ROOT=pathlib.Path(__file__).parents[2]
C=runpy.run_path(str(ROOT/'scripts/baota-account-release-coordinator.py'))
B=runpy.run_path(str(ROOT/'tests/unit/test_baota_account_task_cleanup_release.py'))
R=runpy.run_path(str(ROOT/'scripts/baota-task-completed-reserved.py'))
class Steps(B['Steps']):
    task_cleanup_completed=True
    def __init__(self,fault=None):
        super().__init__(fault)
        self.task_cleanup_boundary=types.SimpleNamespace(adopt_stopped=lambda *a:self.event('adopt_four_stopped'))
    def verify_completed_compatibility(self):self.event('completed_postcheck');return dict(executed_statements=0)
class Tests(unittest.TestCase):
    def run_steps(self,s):return C['coordinate_completed_task_cleanup_release'](s,{},'c'*64,{},'e'*64,'d'*64,'owner','f'*64)
    def test_actual_coordinator_never_replays_or_regrants(self):
        s=Steps();result=self.run_steps(s)
        self.assertEqual(result['migration_statements_run'],0)
        self.assertEqual(s.events,['approval_precheck','adopt_four_stopped','install_preflight','baseline_journal','task_cleanup_prepared','lock','completed_postcheck','retained','purge','install_intent','install','identity','retained','unlock','task_cleanup_database_verified','approval_fixed','activate_own_resume','runtime_ready'])
        self.assertFalse(result['collection_management_complete'])
    def test_failed_postchecks_never_delete_or_activate(self):
        for fault in ['approval_precheck','adopt_four_stopped','install_preflight','baseline_journal','completed_postcheck','retained']:
            s=Steps(fault)
            with self.assertRaisesRegex(RuntimeError,fault):self.run_steps(s)
            self.assertNotIn('purge',s.events);self.assertNotIn('activate_own_resume',s.events)
    def test_wrong_action_cannot_use_completed_path(self):
        for field,value in [('task_cleanup_completed',False),('task_cleanup_rebase',True),('task_cleanup_dba_rebase',True)]:
            s=Steps();setattr(s,field,value)
            with self.assertRaisesRegex(RuntimeError,'explicit_action'):self.run_steps(s)
            self.assertEqual(s.events,[])
    def test_completed_child_receipt_must_prove_zero_execution(self):
        child=C['TaskCleanupProcess'](types.SimpleNamespace(stdin=io.BytesIO()),{})
        sent=[];child.command=sent.append
        for result in [{},dict(completed_postcheck=True,executed_statements=91,completed_statements=91)]:
            child.receive=lambda *a:result
            with self.assertRaisesRegex(RuntimeError,'receipt_unverified'):child.verify_completed_compatibility()
        child.receive=lambda *a:dict(completed_postcheck=True,executed_statements=0,completed_statements=91)
        self.assertEqual(child.verify_completed_compatibility()['executed_statements'],0)
        self.assertEqual(sent,['verify_completed_compatibility']*3)
    def test_real_cli_rejects_ambiguous_missing_and_cross_action_parameters_without_io(self):
        for args in [['--task-cleanup-completed-node-only'],['--task-cleanup-completed-node-only','--task-cleanup-dba-rebase-node-only'],['--task-cleanup-node-only','--task-cleanup-completed-receipt-templates','file']]:
            p=subprocess.run([sys.executable,'-B',str(ROOT/'scripts/deploy-account-baota.py'),*args],capture_output=True,text=True)
            self.assertEqual(p.returncode,2);self.assertNotIn('Windows credential',p.stderr)
    def test_templates_cannot_select_rebase_or_dba(self):
        t=dict(source='a'*40,manifest_sha256='b'*64,definitions={},preflight={},cleanup_approval=dict(protocol='task-cleanup-approval-v1',build_sha='a'*40,actions=['compatibility','purge_history','node_only_restart'],window_start='start',window_end='end'),post_approval_template=dict(protocol='task-completed-postcheck-approval-v1',action='completed_compatibility_postcheck_then_cleanup',production_root='/www/wwwroot/ai选品',build_sha='a'*40,window_start='start',window_end='end'))
        self.assertEqual(R['validate_templates'](t,'a'*40,'b'*64),t)
        t['post_approval_template']['action']='task_compatibility_rebase'
        with self.assertRaisesRegex(RuntimeError,'scope_invalid'):R['validate_templates'](t,'a'*40,'b'*64)
if __name__=='__main__':unittest.main()
