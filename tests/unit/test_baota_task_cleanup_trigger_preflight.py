"""Read-only MySQL57 trigger capability; fixture responses, never a live DB."""
import io
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import unittest

SOURCE = Path(os.environ.get('SCOUTOPS_TRIGGER_PREFLIGHT_SOURCE', 'scripts/deploy-account-baota.py'))
module = runpy.run_path(str(SOURCE))


def value(log_bin=1, trust=0, super_=False):
    return dict(identity=dict(db='product_scout', version='5.7.44', account='product_scout@127.0.0.1'),
                log_bin=log_bin, trust_creators=trust, global_super=super_,
                allowed=not log_bin or bool(trust) or super_)


class Channel:
    def shutdown_write(self):
        pass

    def recv_exit_status(self):
        return 0


class Input(io.StringIO):
    channel = Channel()


class Output(io.BytesIO):
    channel = Channel()


class SSH:
    def __init__(self, response):
        self.response = response
        self.commands = []

    def exec_command(self, command, timeout):
        self.commands.append(command)
        return Input(), Output(json.dumps(self.response).encode()), Output()


deploy = dict(PROJECT_ROOT='/www/wwwroot/ai选品', NODE_BIN='/www/server/nodejs/v20.19.6/bin/node')


class TriggerPreflightTests(unittest.TestCase):
    def test_exact_business_response_blocks_without_mutation(self):
        ssh = SSH(value())
        with self.assertRaisesRegex(RuntimeError, 'task_cleanup_trigger_creation_requires_DBA_review'):
            module['verify_task_cleanup_trigger_capability'](ssh, deploy)
        self.assertEqual(len(ssh.commands), 1)
        self.assertIn('--input-type=module -', ssh.commands[0])
        self.assertNotIn('restart', ssh.commands[0])

    def test_only_actual_satisfying_capability_can_pass(self):
        for observed in (value(log_bin=0), value(trust=1), value(super_=True)):
            self.assertEqual(module['verify_task_cleanup_trigger_capability'](SSH(observed), deploy), observed)

    def test_unknown_or_inconsistent_response_cannot_be_permission(self):
        for observed in ({}, dict(value(), allowed=True), dict(value(), global_super=1),
                         dict(value(), trust_creators=2), dict(value(), identity={'db': 'other'})):
            with self.assertRaisesRegex(RuntimeError, 'preflight_unverified'):
                module['verify_task_cleanup_trigger_capability'](SSH(observed), deploy)

    def test_actual_node_parser_does_not_confuse_database_all_with_global_super(self):
        cases = [
            (1, 0, ['GRANT ALL PRIVILEGES ON `product_scout`.* TO fixture'], False),
            (1, 0, ['GRANT REPLICATION CLIENT ON *.* TO fixture', 'GRANT ALL PRIVILEGES ON `product_scout`.* TO fixture'], False),
            (1, 0, ['GRANT SUPER ON *.* TO fixture'], True),
            (1, 0, ['GRANT ALL PRIVILEGES ON *.* TO fixture'], True),
            (1, 1, ['GRANT ALL PRIVILEGES ON `product_scout`.* TO fixture'], True),
            (0, 0, ['GRANT ALL PRIVILEGES ON `product_scout`.* TO fixture'], True),
        ]
        for log_bin, trust, grants, allowed in cases:
            target = dict(db='product_scout', version='5.7.44', account='product_scout@127.0.0.1',
                          log_bin=log_bin, trust_creators=trust)
            stub = "const target=" + json.dumps(target) + ",grants=" + json.dumps(grants) + ";const mysql={createConnection:async()=>({query:async sql=>{if(sql.startsWith('SELECT DATABASE()'))return [[target]];if(sql==='SHOW GRANTS FOR CURRENT_USER')return [grants.map(x=>({grant:x}))];throw Error('fixture_unexpected_or_mutating_SQL');},end:async()=>{}})};"
            code = module['TASK_CLEANUP_TRIGGER_PREFLIGHT'].replace("import mysql from 'mysql2/promise';", stub)
            env = dict(os.environ, DB_HOST='127.0.0.1', DB_NAME='product_scout', DB_USER='product_scout')
            result = subprocess.run(['node', '--input-type=module'], input=code, capture_output=True,
                                    text=True, encoding='utf-8', env=env)
            self.assertEqual(result.returncode, 0, result.stderr)
            actual = json.loads(result.stdout)
            self.assertEqual(actual['allowed'], allowed)
            self.assertNotIn('GRANT ', result.stdout)

    def test_formal_guard_precedes_publication_and_stop(self):
        source = SOURCE.read_text(encoding='utf-8')
        formal = source[source.index('def execute_task_cleanup('):source.index('\ndef main(')]
        if 'with reserved_dba_coordinator(' in formal:
            reserved = formal[formal.index('with reserved_dba_coordinator('):formal.index('            maintenance = (')]
            self.assertLess(reserved.index('verify_task_cleanup_dba_capability('), reserved.index('transfer_exclusive('))
            self.assertLess(reserved.index('transfer_exclusive('), reserved.index('session.execute()'))
            formal = formal[formal.index('            maintenance = ('):]
        self.assertLess(formal.index('verify_task_cleanup_trigger_capability('), formal.index('transfer_exclusive('))
        self.assertNotIn('SET GLOBAL', module['TASK_CLEANUP_TRIGGER_PREFLIGHT'])
        self.assertNotIn('CREATE TRIGGER', module['TASK_CLEANUP_TRIGGER_PREFLIGHT'])


if __name__ == '__main__':
    if '--observe' in sys.argv:
        if 'verify_task_cleanup_trigger_capability' not in module:
            print(json.dumps({'scope': 'local_ssh_response_model', 'result': 'capability_gate_absent'}))
        else:
            try:
                module['verify_task_cleanup_trigger_capability'](SSH(value()), deploy)
            except RuntimeError as error:
                print(json.dumps({'scope': 'local_ssh_response_model', 'result': str(error)}))
            else:
                raise AssertionError('unsafe_capability_passed')
    else:
        unittest.main()
