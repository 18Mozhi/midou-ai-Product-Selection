"""Real fixed-host read-only probe adapter for the Node-only panel callbacks.

No command line, SSH connection, process action or database migration is started
by importing or constructing this adapter. Parent owns pause and release policy.
"""
import datetime
import hashlib
import json
import os
import pathlib
import re
import subprocess
import time
import stat

ROOT = pathlib.Path('/www/wwwroot/ai选品')
NODE = '/www/server/nodejs/v20.19.6/bin/node'
PROBE = 'scripts/task-cleanup-node-only-probe.mjs'


class NodeOnlyTaskCleanupBoundary:
    def __init__(self, build, drain, control, approved_python_hashes, python_identity, probe_sha256):
        if (not re.fullmatch(r'[a-f0-9]{40}', build or '') or
                not re.fullmatch(r'[a-f0-9]{64}', probe_sha256 or '') or
                drain.root != ROOT or drain.backend != ROOT / 'backend' or
                not isinstance(python_identity, dict) or set(python_identity) != {'pid', 'start_ticks'} or
                any(type(v) is not int or v <= 0 for v in python_identity.values()) or
                set(approved_python_hashes) != control['PYTHON_CLEANUP_MODULES'] or
                any(not re.fullmatch(r'[a-f0-9]{64}', h or '') for h in approved_python_hashes.values())):
            raise RuntimeError('task_cleanup_boundary_adapter_binding_invalid')
        self.build, self.drain, self.control = build, drain, control
        self.hashes, self.python_identity = dict(approved_python_hashes), dict(python_identity)
        self.probe_sha256 = probe_sha256
        self.identity = None

    def collect(self):
        stage = ROOT / 'config' / ('account-release-' + self.build) / 'backend' / PROBE
        fixed = ROOT / 'backend' / PROBE
        selected = stage if stage.exists() else fixed
        if selected.is_symlink() or selected.resolve(strict=True) != selected or not selected.is_file():
            raise RuntimeError('task_cleanup_boundary_probe_path_invalid')
        if hashlib.sha256(selected.read_bytes()).hexdigest() != self.probe_sha256:
            raise RuntimeError('task_cleanup_boundary_probe_hash_changed')
        # Freeze and verify the source again inside Node, then import only
        # builtins from data: so candidate node_modules is not needed. mysql2
        # is resolved by the CLI in the unchanged fixed backend dependency tree.
        source = r'''import fs from 'node:fs';import {createHash} from 'node:crypto';import mysql from 'mysql2/promise';
const [file,sha,parent]=process.argv.slice(1),e=process.env;
if(e.DB_HOST!=='127.0.0.1'||e.DB_NAME!=='product_scout'||e.DB_USER!=='product_scout')throw Error('task_cleanup_probe_target_invalid');
const bytes=fs.readFileSync(file);if(createHash('sha256').update(bytes).digest('hex')!==sha)throw Error('task_cleanup_probe_source_changed');
const {readTaskCleanupNodeBoundary}=await import('data:text/javascript;base64,'+bytes.toString('base64'));
const db=await mysql.createConnection({host:e.DB_HOST,port:Number(e.DB_PORT||3306),user:e.DB_USER,password:e.DB_PASSWORD,database:e.DB_NAME,connectTimeout:5000});
try{await db.query('START TRANSACTION READ ONLY');console.log(JSON.stringify(await readTaskCleanupNodeBoundary(db,{coordinatorPid:Number(parent)})));}finally{await db.rollback();await db.end();}
'''
        result = subprocess.run([NODE, '--env-file=' + str(ROOT / 'config/product_scout.env'),
                                 '--input-type=module', '-e', source, str(selected), self.probe_sha256, str(os.getpid())],
                                cwd=str(ROOT / 'backend'), capture_output=True, text=True, encoding='utf-8', timeout=20)
        if result.returncode:
            raise RuntimeError('task_cleanup_boundary_live_probe_failed')
        try:
            observed = json.loads(result.stdout)
        except (ValueError, TypeError):
            raise RuntimeError('task_cleanup_boundary_live_probe_invalid') from None
        return observed

    def verify(self, phase, previous=None, *, drain=False):
        if not self.drain.pause_attempted:
            raise RuntimeError('task_cleanup_boundary_owned_pause_required')
        if drain:
            self.drain.drain()
        observed = self.collect()
        if observed.get('python_identity') != self.python_identity or observed.get('pause_owner') != self.drain.owner:
            raise RuntimeError('task_cleanup_boundary_python_or_owner_changed')
        intake = observed.get('intake')
        if (not isinstance(intake, dict) or set(intake) != {'schedules', 'rules', 'waiting', 'in_flight',
                'browser_leased', 'scheduler_leases', 'profile_leases'} or
                any(type(v) is not int or v != 0 for v in intake.values())):
            raise RuntimeError('task_cleanup_boundary_intake_not_drained')
        if phase == 'before':
            observed['drain_samples'] = [dict(observed_at=datetime.datetime.fromtimestamp(s['observed_at_unix'], datetime.timezone.utc).isoformat(),
                                             **s['counts']) for s in self.drain.samples[-4:]]
        return self.control['verify_node_only_cleanup_observation'](observed, self.hashes, phase=phase, previous=previous)

    def adopt_stopped(self, owner, pause_sha256):
        """Explicit completed-DDL continuation: never invent live Worker snapshots."""
        if (self.identity is not None or not re.fullmatch(r'[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}', owner or '') or
                not re.fullmatch(r'[a-f0-9]{64}', pause_sha256 or '')):
            raise RuntimeError('task_cleanup_boundary_adoption_binding_invalid')
        pause = ROOT / 'runtime/verification/collection-claims.pause'
        def check_pause():
            s = pause.lstat()
            if (not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or pause.resolve() != pause or
                    hashlib.sha256(pause.read_bytes()).hexdigest() != pause_sha256 or
                    json.loads(pause.read_text(encoding='utf-8')).get('maintenanceId') != owner):
                raise RuntimeError('task_cleanup_boundary_adopted_pause_changed')
        check_pause()
        self.drain.owner, self.drain.pause_attempted = owner, True
        expected = dict(python_identity=dict(self.python_identity), pause_owner=owner)
        samples = []
        for i in range(4):
            if i: time.sleep(2)
            check_pause()
            samples.append(self.verify('after', expected))
        check_pause()
        if any(sample != expected for sample in samples):
            raise RuntimeError('task_cleanup_boundary_adoption_samples_changed')
        self.identity = expected
        self.stopped_adoption_samples = samples
        return expected

    def quiesce(self, phase, previous):
        if phase == 'before' and previous is None and self.identity is None:
            self.identity = self.verify('before', drain=True)
            return self.identity
        if phase == 'after' and self.identity is not None and previous == self.identity:
            return self.verify('after', previous)
        raise RuntimeError('task_cleanup_boundary_quiesce_phase_invalid')

    def activate(self, phase, previous):
        if self.identity is None:
            raise RuntimeError('task_cleanup_boundary_activation_without_quiesce')
        if phase == 'before' and previous is None:
            return self.verify('after', self.identity)
        if phase == 'after' and previous == self.identity:
            self.drain.verify_active(self.build)
            current = self.verify('before', drain=True)
            if current == self.identity:
                return current
        raise RuntimeError('task_cleanup_boundary_activate_phase_invalid')
