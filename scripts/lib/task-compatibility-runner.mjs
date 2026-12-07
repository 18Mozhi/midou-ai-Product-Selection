import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  buildTaskProvenancePlan,
  taskExecutionTables,
} from "./collection-task-provenance-plan.mjs";
import {
  taskCompatibilityAddedColumns,
  captureTaskCompatibilityPreservation,
  captureTaskRebasePreservation,
  compareTaskCompatibilityPreservation,
} from "./task-cleanup-preservation.mjs";
import {
  assertAccountProductionTarget,
  assertAccountProductionFence,
} from "./account-production-fence.mjs";
import {
  assertTaskHistoryCompatibilityInstalled,
  assertTaskHistoryWritersDrained,
} from "./collection-task-history-purge.mjs";
import { executeMigrationStatement } from "../apply-deployment-migrations.mjs";

const hash = (value) =>
  createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");
const norm = (sql) => sql.trim().replace(/;$/, "").replace(/\s+/g, " ");
const canonical = (values) =>
  values
    .map((x) =>
      JSON.stringify(Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)))),
    )
    .sort();
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const normalized = (state) =>
  Object.fromEntries(Object.entries(state).map(([k, v]) => [k, canonical(v)]));
const fail = (condition, code) => {
  if (condition) throw Error(code);
};
const DBA_TRIGGER_CAPABILITY = Symbol("explicit-sequential-dba-trigger-capability");

export function createTaskCompatibilityDbaRebaseExecutor(policy, coordinator) {
  fail(
    typeof coordinator?.execute !== "function" || typeof coordinator?.assertComplete !== "function",
    "task_rebase_dba_coordinator_required",
  );
  const capability = Object.freeze({
    execute: coordinator.execute.bind(coordinator),
    assertComplete: coordinator.assertComplete.bind(coordinator),
  });
  // Only trusted captured callbacks select this route, never an operation JSON field.
  const callbacks = Object.fromEntries(
    [
      "authorize",
      "assertWritersStopped",
      "verifyOwnership",
      "verifyDefinitions",
      "readOriginalJournal",
    ].map((name) => {
      fail(typeof policy?.[name] !== "function", "task_rebase_independent_policy_required");
      return [name, policy[name].bind(policy)];
    }),
  );
  return createTaskCompatibilityRebaseExecutor({
    ...callbacks,
    [DBA_TRIGGER_CAPABILITY]: capability,
  });
}

export function assertTaskCompatibilityMysql57Statement(sql) {
  fail(
    /^ALTER TABLE /.test(sql) && /DROP FOREIGN KEY/.test(sql) && /ADD CONSTRAINT/.test(sql),
    "task_compatibility_mysql57_mixed_fk_alter_unsupported",
  );
}

/** Programmatic capability only: no CLI, default policy, environment switch or runtime registration. */
export function createTaskCompatibilityRebaseExecutor(policy) {
  const required = [
    "authorize",
    "assertWritersStopped",
    "verifyOwnership",
    "verifyDefinitions",
    "readOriginalJournal",
  ];
  fail(
    !policy || required.some((name) => typeof policy[name] !== "function"),
    "task_rebase_independent_policy_required",
  );
  // Capture callbacks separately from all loaded operation parameters.
  const capabilities = Object.fromEntries(
    required.map((name) => [name, policy[name].bind(policy)]),
  );
  // Separate opt-in factory below is the only way to bind a DBA trigger capability.
  const triggerCapability = policy[DBA_TRIGGER_CAPABILITY] ?? null;
  return async function executeRebase(
    db,
    {
      pristineSchema,
      expectedSchemaSha256,
      reconciliationInput,
      expectedReplacementForwardSha256,
      expectedBeforeDefinitionsSha256,
      expectedAfterDefinitionsSha256,
      buildSha,
      evidenceRoot,
      journal,
    } = {},
  ) {
    const reject = (condition, suffix) => fail(condition, "task_rebase_" + suffix);
    const schema = structuredClone(pristineSchema);
    const originalInput = structuredClone(reconciliationInput);
    const plan = buildTaskProvenancePlan(schema);
    reject(
      plan.schema_sha256 !== expectedSchemaSha256 ||
        !/^[a-f0-9]{40}$/.test(buildSha ?? "") ||
        typeof evidenceRoot !== "string" ||
        !isAbsolute(evidenceRoot) ||
        ![expectedBeforeDefinitionsSha256, expectedAfterDefinitionsSha256].every((x) =>
          /^[a-f0-9]{64}$/.test(x ?? ""),
        ) ||
        hash(plan.forward_statements) !== expectedReplacementForwardSha256,
      "binding_invalid",
    );
    reject(
      typeof journal?.read !== "function" ||
        typeof journal?.append !== "function" ||
        typeof journal.path !== "string" ||
        !isAbsolute(journal.path),
      "new_journal_required",
    );
    reject((await journal.read()).length !== 0, "existing_journal_refuse_replay");
    const binding = Object.freeze({
      new_journal_path: journal.path,
      evidence_root: evidenceRoot,
      action: "task_compatibility_rebase",
      build_sha: buildSha,
      schema_sha256: expectedSchemaSha256,
      original_journal_sha256: originalInput?.expectedJournalSha256,
      original_forward_sha256: originalInput?.expectedForwardSha256,
      replacement_forward_sha256: expectedReplacementForwardSha256,
      before_definitions_sha256: expectedBeforeDefinitionsSha256,
      after_definitions_sha256: expectedAfterDefinitionsSha256,
    });
    const bindingSha = hash(binding);
    const authorization = async () => {
      const result = await capabilities.authorize(db, binding);
      reject(
        result?.status !== "authorized" || result.binding_sha256 !== bindingSha,
        "authorization_unverified",
      );
    };
    const originalBytes = async () => {
      const bytes = await capabilities.readOriginalJournal(db, binding);
      reject(
        !(bytes instanceof Uint8Array) ||
          bytes.byteLength > 8 * 1024 * 1024 ||
          createHash("sha256").update(bytes).digest("hex") !== binding.original_journal_sha256,
        "original_journal_changed",
      );
      return Buffer.from(bytes);
    };
    const fence = async () => {
      await authorization();
      reject(
        (await capabilities.assertWritersStopped(db, binding)) === false,
        "writers_not_stopped",
      );
      await assertAccountProductionTarget(db);
      await assertAccountProductionFence(db, "task_rebase_fence_lost");
      const [[settings]] = await db.query(
        "SELECT @@session.autocommit autocommit,@@session.foreign_key_checks fk_checks",
      );
      reject(
        Number(settings?.autocommit) !== 1 || Number(settings?.fk_checks) !== 1,
        "session_drift",
      );
      await originalBytes();
    };
    const ownership = async () => {
      await fence();
      const proof = await capabilities.verifyOwnership(db, binding);
      reject(proof?.status !== "runtime_ownership_verified", "ownership_unverified");
      await fence();
    };
    const definitions = async (phase) => {
      await fence();
      const expected =
        phase === "before" ? expectedBeforeDefinitionsSha256 : expectedAfterDefinitionsSha256;
      const proof = await capabilities.verifyDefinitions(db, {
        binding,
        phase,
        expected_sha256: expected,
      });
      reject(
        proof?.status !== "complete_definitions_verified" || proof.sha256 !== expected,
        "full_definitions_unverified",
      );
      await fence();
    };
    const history = async () => {
      await fence();
      const [[row]] = await db.query(
        "SELECT COUNT(*) mismatches FROM automatic_source_schedules " +
          "WHERE NOT (CAST(last_task_id AS BINARY) <=> CAST(historical_last_task_id AS BINARY))",
      );
      reject(Number(row?.mismatches) !== 0, "history_bytes_mismatch");
      await fence();
    };
    await fence();
    await assertTaskHistoryWritersDrained(db);
    const [grants] = await db.query("SHOW GRANTS FOR CURRENT_USER");
    reject(
      !grants.some((row) =>
        Object.values(row).some((value) => {
          const m = /^GRANT (.+?) ON (?:\*|`?product_scout`?)\.\* TO /i.exec(String(value));
          return (
            m &&
            m[1]
              .split(",")
              .some((p) => ["TRIGGER", "ALL PRIVILEGES"].includes(p.trim().toUpperCase()))
          );
        }),
      ),
      "trigger_visibility_unverified",
    );
    const tables = [...new Set([...taskExecutionTables, ...plan.retained_tables])];
    let state = await catalog(db, tables);
    const proposal = proposeTaskCompatibilityRebase({
      reconciliationInput: {
        ...originalInput,
        journalBytes: await originalBytes(),
        observedCatalog: state,
      },
      replacementStatements: plan.forward_statements,
      expectedReplacementForwardSha256,
    });
    let projected = state;
    for (const sql of plan.forward_statements.slice(5)) {
      assertTaskCompatibilityMysql57Statement(sql);
      projected = advance(projected, sql);
    }
    await definitions("before");
    await ownership();
    await history();
    const before = await captureTaskRebasePreservation(db, { evidenceRoot, assertFence: fence });
    await definitions("before");
    await ownership();
    await history();
    const records = [];
    let journalTrusted = true,
      completed = 0,
      uncertain = null;
    const append = async (payload) => {
      const row = {
        sequence: records.length,
        previous_sha256: records.length ? hash(records.at(-1)) : "0".repeat(64),
        ...payload,
      };
      journalTrusted = false;
      await journal.append(row);
      reject(!same(await journal.read(), [...records, row]), "new_journal_readback_mismatch");
      records.push(row);
      journalTrusted = true;
    };
    try {
      await append({
        kind: "rebase_begin",
        protocol: "task_compatibility_rebase_v1",
        binding_sha256: bindingSha,
        original_journal_sha256: proposal.original_journal_sha256,
        original_uncertain_step: 2,
        original_uncertain_execution: "unknown",
        before,
      });
      await fence();
      await history();
      await append({
        kind: "state_adopted",
        indices: [0, 1, 2, 3, 4],
        semantics: "observed_state_not_execution_claim",
        metadata_sha256: hash(normalized(state)),
        original_uncertain_execution: "unknown",
      });
      for (let index = 5; index < plan.forward_statements.length; index++) {
        const sql = plan.forward_statements[index];
        await fence();
        uncertain = index;
        await append({ kind: "started", index, sha256: hash(sql) });
        if (triggerCapability !== null && /^CREATE TRIGGER /.test(sql)) {
          await triggerCapability.execute(db, { index, sql, binding });
        } else {
          await executeMigrationStatement((value) => db.query(value), sql, { retryDelaysMs: [] });
        }
        await fence();
        state = advance(state, sql);
        reject(
          !same(normalized(state), normalized(await catalog(db, tables))),
          "step_metadata_mismatch",
        );
        await append({
          kind: "verified",
          index,
          sha256: hash(sql),
          metadata_sha256: hash(normalized(state)),
        });
        completed++;
        uncertain = null;
      }
      await assertTaskHistoryCompatibilityInstalled(db, plan, schema);
      await definitions("after");
      await ownership();
      await history();
      const after = await captureTaskCompatibilityPreservation(db, {
        evidenceRoot,
        assertFence: fence,
        stage: "after",
      });
      const preservation = compareTaskCompatibilityPreservation(before, after);
      await definitions("after");
      await ownership();
      await history();
      await fence();
      if (triggerCapability !== null) await triggerCapability.assertComplete(db, binding);
      const result = {
        status: "rebase_compatibility_verified",
        executed_statements: completed,
        adopted_state_indices: [0, 1, 2, 3, 4],
        original_uncertain_execution: "unknown",
        preservation,
        original_journal_sha256: proposal.original_journal_sha256,
        can_purge: false,
      };
      await append({ kind: "complete", ...result });
      return result;
    } catch (cause) {
      if (journalTrusted) {
        try {
          await append({
            kind: "interrupted",
            completed_steps: completed,
            uncertain_step: uncertain,
          });
        } catch {
          /* retain the original failure */
        }
      }
      const error = new Error("task_rebase_stopped_no_automatic_replay", { cause });
      error.completed_steps = completed;
      error.uncertain_step = uncertain;
      throw error;
    }
  };
}

/** Pure, offline diagnosis only. It cannot execute SQL, authorize or resume a run. */
export function reconcileTaskCompatibilityJournal({
  journalBytes,
  expectedJournalSha256,
  originalStatements,
  expectedSchemaSha256,
  expectedForwardSha256,
  initialCatalog,
  expectedInitialCatalogSha256,
  observedCatalog,
}) {
  const reject = (condition, suffix) =>
    fail(condition, "task_compatibility_reconciliation_" + suffix);
  const sha = (value) => createHash("sha256").update(value).digest("hex");
  const record = (value) =>
    value !== null &&
    typeof value === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
  const exactKeys = (value, keys) =>
    record(value) && same(Object.keys(value).sort(), [...keys].sort());
  const digest = (value) => /^[a-f0-9]{64}$/.test(value ?? "");
  reject(
    ![
      expectedJournalSha256,
      expectedSchemaSha256,
      expectedForwardSha256,
      expectedInitialCatalogSha256,
    ].every(digest),
    "binding_invalid",
  );
  reject(
    !(journalBytes instanceof Uint8Array) ||
      journalBytes.byteLength === 0 ||
      journalBytes.byteLength > 8 * 1024 * 1024,
    "journal_size_invalid",
  );
  const bytes = Buffer.from(journalBytes);
  reject(sha(bytes) !== expectedJournalSha256, "journal_digest_mismatch");
  reject(
    !Array.isArray(originalStatements) ||
      originalStatements.length === 0 ||
      originalStatements.length > 1000 ||
      originalStatements.some(
        (sql) => typeof sql !== "string" || !sql.trim() || sql.length > 65536,
      ) ||
      hash(originalStatements) !== expectedForwardSha256,
    "original_plan_mismatch",
  );
  let text, records;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    reject(!text.endsWith("\n"), "journal_incomplete");
    const lines = text.slice(0, -1).split("\n");
    reject(
      lines.some((line) => !line.trim()) || lines.length > 2 * originalStatements.length + 2,
      "journal_record_count_invalid",
    );
    records = lines.map((line) => JSON.parse(line));
  } catch {
    throw Error("task_compatibility_reconciliation_journal_format_invalid");
  }
  const fields = {
    columns: ["table", "name", "type", "nullable", "collation", "extra", "generation"],
    fks: ["table", "column", "parent", "parent_column", "name", "rule"],
    triggers: ["table", "name", "timing", "event", "body"],
    indexes: ["table", "name", "column", "ordinal", "non_unique", "sub_part", "type"],
    engines: ["table", "engine"],
  };
  const catalog = (value) => {
    reject(!exactKeys(value, Object.keys(fields)), "catalog_shape_invalid");
    const result = {};
    for (const [key, keys] of Object.entries(fields)) {
      reject(!Array.isArray(value[key]) || value[key].length > 50000, "catalog_shape_invalid");
      reject(
        value[key].some(
          (row) =>
            !exactKeys(row, keys) ||
            Object.values(row).some(
              (v) =>
                v !== null &&
                !((typeof v === "string" && v.length <= 65536) || Number.isSafeInteger(v)),
            ),
        ),
        "catalog_shape_invalid",
      );
      result[key] = structuredClone(value[key]);
    }
    reject(Buffer.byteLength(JSON.stringify(result)) > 8 * 1024 * 1024, "catalog_size_invalid");
    return result;
  };
  let state = catalog(initialCatalog);
  const observed = catalog(observedCatalog);
  reject(hash(normalized(state)) !== expectedInitialCatalogSha256, "initial_catalog_mismatch");
  const first = records[0];
  reject(
    !exactKeys(first, ["kind", "schema_sha256", "forward_sha256", "before"]) ||
      first.kind !== "begin" ||
      first.schema_sha256 !== expectedSchemaSha256 ||
      first.forward_sha256 !== expectedForwardSha256 ||
      !record(first.before),
    "header_mismatch",
  );
  let verified = 0,
    pending = null;
  for (const row of records.slice(1)) {
    if (row?.kind === "started") {
      reject(
        !exactKeys(row, ["kind", "index", "sha256"]) ||
          pending !== null ||
          row.index !== verified ||
          verified >= originalStatements.length ||
          row.sha256 !== hash(originalStatements[verified]),
        "started_prefix_invalid",
      );
      pending = row.index;
    } else if (row?.kind === "verified") {
      reject(
        !exactKeys(row, ["kind", "index", "sha256", "metadata_sha256"]) ||
          pending === null ||
          row.index !== pending ||
          row.sha256 !== hash(originalStatements[pending]),
        "verified_prefix_invalid",
      );
      state = advance(state, originalStatements[pending]);
      reject(row.metadata_sha256 !== hash(normalized(state)), "verified_metadata_mismatch");
      verified++;
      pending = null;
    } else {
      throw Error("task_compatibility_reconciliation_unexpected_record");
    }
  }
  const observedHash = hash(normalized(observed));
  const matches = [];
  if (observedHash === hash(normalized(state))) matches.push("after_verified_prefix");
  if (
    pending !== null &&
    observedHash === hash(normalized(advance(state, originalStatements[pending])))
  )
    matches.push("after_uncertain_statement");
  reject(matches.length === 0, "observed_catalog_drift");
  return {
    status: "read_only_reconciled",
    original_journal_sha256: expectedJournalSha256,
    original_forward_sha256: expectedForwardSha256,
    observed_metadata_sha256: observedHash,
    verified_steps: verified,
    uncertain_step: pending,
    uncertain_execution: pending === null ? "no_pending_statement_record" : "unknown",
    metadata_matches: matches,
    metadata_only: true,
    preservation_verified: false,
    can_resume: false,
    can_purge: false,
  };
}

/** Describe a possible NEW audited run, never claim or execute the old unknown step. */
export function proposeTaskCompatibilityRebase({
  reconciliationInput,
  replacementStatements,
  expectedReplacementForwardSha256,
}) {
  const reject = (condition, suffix) =>
    fail(condition, "task_compatibility_rebase_proposal_" + suffix);
  const diagnosis = reconcileTaskCompatibilityJournal(reconciliationInput);
  const original = reconciliationInput.originalStatements;
  reject(
    original.length !== 70 ||
      diagnosis.verified_steps !== 2 ||
      diagnosis.uncertain_step !== 2 ||
      diagnosis.uncertain_execution !== "unknown" ||
      !same(diagnosis.metadata_matches, ["after_verified_prefix", "after_uncertain_statement"]),
    "unsupported_interruption",
  );
  reject(
    !Array.isArray(replacementStatements) ||
      replacementStatements.length !== 96 ||
      replacementStatements.some(
        (sql) => typeof sql !== "string" || !sql.trim() || sql.length > 65536,
      ) ||
      !/^[a-f0-9]{64}$/.test(expectedReplacementForwardSha256 ?? "") ||
      hash(replacementStatements) !== expectedReplacementForwardSha256,
    "replacement_binding_invalid",
  );
  const prefix = "ALTER TABLE `automatic_source_schedules` ";
  const expected = [
    prefix +
      "ADD COLUMN `historical_last_task_id` CHAR(36) CHARACTER SET ascii COLLATE ascii_general_ci NULL;",
    "UPDATE `automatic_source_schedules` SET `historical_last_task_id`=`last_task_id`;",
    prefix + "DROP FOREIGN KEY `fk_automatic_source_schedule_task`;",
    prefix +
      "MODIFY COLUMN `last_task_id` CHAR(36) CHARACTER SET ascii COLLATE ascii_general_ci NULL;",
    prefix +
      "ADD CONSTRAINT `fk_automatic_source_schedule_task` FOREIGN KEY (`last_task_id`) REFERENCES `collection_tasks` (`id`) ON DELETE SET NULL;",
  ];
  const oldAlter =
    prefix +
    expected
      .slice(2)
      .map((sql) => sql.slice(prefix.length, -1))
      .join(", ") +
    ";";
  reject(
    !same(replacementStatements.slice(0, 5), expected) ||
      !same(original.slice(0, 3), [expected[0], expected[1], oldAlter]),
    "known_prefix_required",
  );
  const effects = (statements) => {
    const alterations = [],
      other = [];
    for (const sql of statements) {
      const match = /^ALTER TABLE `([^`]+)` ([\s\S]+);$/.exec(sql);
      if (match) {
        alterations.push(...clauses(match[2]).map((clause) => JSON.stringify([match[1], clause])));
      } else other.push(sql);
    }
    return { alterations: alterations.sort(), other };
  };
  reject(!same(effects(original), effects(replacementStatements)), "plan_effects_changed");
  const ordered = (value) =>
    Object.fromEntries(
      ["columns", "fks", "triggers", "indexes", "engines"].map((key) => [
        key,
        structuredClone(value[key]),
      ]),
    );
  const initial = ordered(reconciliationInput.initialCatalog);
  const observed = ordered(reconciliationInput.observedCatalog);
  reject(
    initial.triggers.some((row) => row.table === "automatic_source_schedules") ||
      initial.columns.some(
        (row) => row.table === "automatic_source_schedules" && (row.extra || row.generation),
      ),
    "prefix_column_or_trigger_effects",
  );
  const projected = (state, statements) => statements.reduce(advance, state);
  const metadataHash = (state) => hash(normalized(state));
  const final = metadataHash(projected(initial, original));
  reject(
    metadataHash(projected(initial, replacementStatements.slice(0, 5))) !==
      metadataHash(observed) ||
      metadataHash(projected(initial, replacementStatements)) !== final ||
      metadataHash(projected(observed, replacementStatements.slice(5))) !== final,
    "metadata_projection_changed",
  );
  // This predicate is a FUTURE same-connection read gate, not a claim that rows match now.
  const lineagePredicate =
    "SELECT COUNT(*) mismatches FROM automatic_source_schedules " +
    "WHERE NOT (CAST(last_task_id AS BINARY) <=> CAST(historical_last_task_id AS BINARY))";
  return {
    status: "offline_rebase_proposal_only",
    original_journal_sha256: diagnosis.original_journal_sha256,
    original_forward_sha256: diagnosis.original_forward_sha256,
    original_uncertain_step: diagnosis.uncertain_step,
    original_uncertain_execution: "unknown",
    replacement_forward_sha256: expectedReplacementForwardSha256,
    replacement_statement_count: replacementStatements.length,
    adoption_mode: "observed_state_candidate_not_execution_receipt",
    adoption_candidate_indices: [0, 1, 2, 3, 4],
    remaining_start_index: 5,
    remaining_statement_count: replacementStatements.length - 5,
    remaining_statements_sha256: hash(replacementStatements.slice(5)),
    final_catalog_equivalent: true,
    catalog_equivalence_scope: "tracked_columns_fks_triggers_indexes_engines_only",
    final_catalog_sha256: final,
    required_history_predicate_sha256: hash(lineagePredicate),
    required_gates: [
      "new_specific_authorization",
      "same_connection_stopped_writer_fence",
      "current_full_ownership",
      "current_full_table_definition",
      "current_full_data_and_file_preservation",
      "current_byte_exact_history_match",
      "new_append_only_audit_link",
    ],
    requires_new_approval: true,
    current_table_definition_verified: false,
    current_data_match_verified: false,
    preservation_verified: false,
    execution_enabled: false,
    can_resume: false,
    can_purge: false,
  };
}

// Exclusive creation only; never truncates or reuses a prior run. Payloads are
// operation hashes, schema checks and preservation digests, not rows or secrets.
export async function createTaskCompatibilityJournal(path) {
  fail(!isAbsolute(path), "task_compatibility_absolute_journal_required");
  const file = await open(path, "wx", 0o600);
  let closed = false;
  return Object.freeze({
    path,
    async read() {
      fail(closed, "task_compatibility_journal_closed");
      const raw = await readFile(path, "utf8");
      return raw
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
    async append(record) {
      fail(closed, "task_compatibility_journal_closed");
      await file.appendFile(JSON.stringify(record) + "\n", "utf8");
      await file.sync();
    },
    async close() {
      if (!closed) {
        closed = true;
        await file.close();
      }
    },
  });
}

async function catalog(db, tables) {
  const marks = tables.map(() => "?").join(",");
  const [columns] = await db.query(
    "SELECT TABLE_NAME table_name,COLUMN_NAME column_name,COLUMN_TYPE column_type,IS_NULLABLE is_nullable,COLLATION_NAME collation_name,EXTRA extra,GENERATION_EXPRESSION generation_expression FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (" +
      marks +
      ")",
    tables,
  );
  const [fks] =
    await db.query(`SELECT k.TABLE_NAME table_name,k.COLUMN_NAME column_name,k.CONSTRAINT_NAME constraint_name,k.REFERENCED_TABLE_NAME parent_table,k.REFERENCED_COLUMN_NAME parent_column,r.DELETE_RULE delete_rule
    FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.TABLE_NAME=k.TABLE_NAME AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME
    WHERE k.TABLE_SCHEMA=DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL`);
  const [triggers] = await db.query(
    "SELECT TRIGGER_NAME name,EVENT_OBJECT_TABLE table_name,ACTION_TIMING timing,EVENT_MANIPULATION event,ACTION_STATEMENT body FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN (" +
      marks +
      ")",
    tables,
  );
  const [indexes] = await db.query(
    "SELECT TABLE_NAME table_name,INDEX_NAME name,COLUMN_NAME column_name,SEQ_IN_INDEX ordinal,NON_UNIQUE non_unique,SUB_PART sub_part,INDEX_TYPE index_type FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (" +
      marks +
      ")",
    tables,
  );
  const [engines] = await db.query(
    "SELECT TABLE_NAME table_name,ENGINE engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (" +
      marks +
      ")",
    tables,
  );
  return {
    columns: columns.map((x) => ({
      table: x.table_name,
      name: x.column_name,
      type: x.column_type,
      nullable: x.is_nullable,
      collation: x.collation_name ?? null,
      extra: x.extra ?? "",
      generation: x.generation_expression ?? "",
    })),
    fks: fks.map((x) => ({
      table: x.table_name,
      column: x.column_name,
      parent: x.parent_table,
      parent_column: x.parent_column,
      name: x.constraint_name,
      rule: x.delete_rule,
    })),
    triggers: triggers.map((x) => ({
      table: x.table_name,
      name: x.name,
      timing: x.timing,
      event: x.event,
      body: norm(x.body),
    })),
    indexes: indexes.map((x) => ({
      table: x.table_name,
      name: x.name,
      column: x.column_name,
      ordinal: Number(x.ordinal),
      non_unique: Number(x.non_unique),
      sub_part: x.sub_part == null ? null : Number(x.sub_part),
      type: x.index_type,
    })),
    engines: engines.map((x) => ({ table: x.table_name, engine: x.engine })),
  };
}

function pristine(state, schema, plan, tables) {
  fail(
    !same(
      canonical(state.engines),
      canonical(tables.map((table) => ({ table, engine: "InnoDB" }))),
    ),
    "task_compatibility_engine_drift",
  );
  const execution = new Set(taskExecutionTables);
  const original = schema.fks.map((x) => ({
    table: x.table_name,
    column: x.column_name,
    parent: x.parent_table,
    parent_column: x.parent_column,
    name: x.constraint_name,
    rule: x.delete_rule,
  }));
  fail(
    !same(
      canonical(state.fks.filter((x) => execution.has(x.parent))),
      canonical(original.filter((x) => execution.has(x.parent))),
    ),
    "task_compatibility_fk_graph_drift",
  );
  for (const f of original)
    fail(state.fks.filter((x) => same(x, f)).length !== 1, "task_compatibility_original_fk_drift");
  for (const c of schema.columns) {
    const rows = state.columns.filter((x) => x.table === c.table_name && x.name === c.column_name);
    fail(
      rows.length !== 1 ||
        !same(
          [rows[0].type, rows[0].nullable, rows[0].collation],
          [c.column_type, c.is_nullable, c.collation_name ?? null],
        ),
      "task_compatibility_original_column_drift",
    );
  }
  for (const [table, names] of Object.entries(taskCompatibilityAddedColumns))
    fail(
      state.columns.some((x) => x.table === table && names.includes(x.name)),
      "task_compatibility_already_or_partially_installed",
    );
  fail(state.triggers.length !== 0, "task_compatibility_existing_trigger_requires_review");
  fail(
    state.columns.some((x) => plan.retained_tables.includes(x.table) && (x.extra || x.generation)),
    "task_compatibility_column_effect_drift",
  );
  for (const index of plan.index_requirements)
    fail(
      state.indexes.some((x) => x.table === index.table && x.name === index.name),
      "task_compatibility_index_collision",
    );
}

function clauses(sql) {
  const out = [];
  let start = 0,
    depth = 0;
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] === "(") depth++;
    if (sql[i] === ")") depth--;
    if (sql[i] === "," && depth === 0) {
      out.push(sql.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(sql.slice(start).trim());
  return out;
}
function columnShape(table, name, spec) {
  const type = /^(CHAR\(36\)|VARCHAR\(128\)|JSON|SMALLINT UNSIGNED)/i.exec(spec);
  fail(!type || !/ NULL$/.test(spec), "task_compatibility_unrecognized_column_plan");
  const raw = type[1].toLowerCase();
  return {
    table,
    name,
    type: raw === "smallint unsigned" ? "smallint(5) unsigned" : raw,
    nullable: "YES",
    collation: /^(?:VAR)?CHAR/i.test(raw)
      ? (/COLLATE (ascii_general_ci|ascii_bin)/.exec(spec)?.[1] ?? "ascii_general_ci")
      : null,
    extra: "",
    generation: "",
  };
}
// Interpret ONLY the locally compiled statements, not arbitrary caller SQL.
function advance(state, sql) {
  const next = structuredClone(state);
  let m = /^ALTER TABLE `([^`]+)` ([\s\S]+);$/.exec(sql);
  if (m) {
    const table = m[1];
    for (const clause of clauses(m[2])) {
      let c = /^ADD COLUMN `?([a-z_]+)`? (.+)$/.exec(clause);
      if (c) {
        fail(
          next.columns.some((x) => x.table === table && x.name === c[1]),
          "task_compatibility_column_collision",
        );
        next.columns.push(columnShape(table, c[1], c[2]));
        continue;
      }
      c = /^MODIFY COLUMN `([^`]+)` (.+)$/.exec(clause);
      if (c) {
        const at = next.columns.findIndex((x) => x.table === table && x.name === c[1]);
        fail(at < 0, "task_compatibility_column_missing");
        next.columns[at] = columnShape(table, c[1], c[2]);
        continue;
      }
      c = /^DROP FOREIGN KEY `([^`]+)`$/.exec(clause);
      if (c) {
        fail(
          next.fks.filter((x) => x.table === table && x.name === c[1]).length !== 1,
          "task_compatibility_fk_missing",
        );
        next.fks = next.fks.filter((x) => !(x.table === table && x.name === c[1]));
        continue;
      }
      c =
        /^ADD CONSTRAINT `([^`]+)` FOREIGN KEY \(`([^`]+)`\) REFERENCES `([^`]+)` \(`([^`]+)`\) ON DELETE SET NULL$/.exec(
          clause,
        );
      if (c) {
        next.fks.push({
          table,
          name: c[1],
          column: c[2],
          parent: c[3],
          parent_column: c[4],
          rule: "SET NULL",
        });
        continue;
      }
      c = /^ADD INDEX `([^`]+)` \((.+)\)$/.exec(clause);
      if (c) {
        fail(
          next.indexes.some((x) => x.table === table && x.name === c[1]),
          "task_compatibility_index_collision",
        );
        c[2]
          .split(",")
          .map((x) => x.trim().replaceAll("`", ""))
          .forEach((column, i) =>
            next.indexes.push({
              table,
              name: c[1],
              column,
              ordinal: i + 1,
              non_unique: 1,
              sub_part: null,
              type: "BTREE",
            }),
          );
        continue;
      }
      throw Error("task_compatibility_unrecognized_alter_plan");
    }
    return next;
  }
  m = /^CREATE TRIGGER `([^`]+)` BEFORE (INSERT|UPDATE) ON `([^`]+)` FOR EACH ROW ([\s\S]+)$/.exec(
    sql,
  );
  if (m) {
    next.triggers.push({
      name: m[1],
      table: m[3],
      timing: "BEFORE",
      event: m[2],
      body: norm(m[4]),
    });
    return next;
  }
  fail(
    !/^UPDATE [a-z`_]+(?: [a-z])? (?:SET|JOIN) /.test(sql),
    "task_compatibility_unrecognized_statement_plan",
  );
  return next;
}

export async function runTaskCompatibility(
  db,
  {
    mode = "verify",
    pristineSchema,
    expectedSchemaSha256,
    evidenceRoot,
    assertWritersStopped,
    journal,
  } = {},
) {
  fail(
    !["verify", "apply"].includes(mode) || typeof assertWritersStopped !== "function",
    "task_compatibility_coordinator_required",
  );
  const plan = buildTaskProvenancePlan(pristineSchema);
  fail(
    !/^[a-f0-9]{64}$/.test(expectedSchemaSha256 ?? "") ||
      plan.schema_sha256 !== expectedSchemaSha256,
    "task_compatibility_plan_digest_mismatch",
  );
  if (mode === "apply") {
    fail(
      typeof journal?.read !== "function" || typeof journal?.append !== "function",
      "task_compatibility_durable_journal_required",
    );
    fail(
      (await journal.read()).length !== 0,
      "task_compatibility_interrupted_or_completed_refuse_replay",
    );
  }
  await assertAccountProductionTarget(db);
  const assertFence = async () => {
    await assertWritersStopped();
    await assertAccountProductionFence(db, "task_compatibility_requires_stopped_writers");
  };
  await assertFence();
  // Empty TRIGGERS rows are not proof of absence without metadata visibility.
  // Parse privilege/scope only; never return or log GRANT account/auth clauses.
  const [grants] = await db.query("SHOW GRANTS FOR CURRENT_USER");
  const triggerVisible = grants.some((row) =>
    Object.values(row).some((value) => {
      const match = /^GRANT (.+?) ON (?:\*|`?product_scout`?)\.\* TO /i.exec(String(value));
      return (
        match &&
        match[1]
          .split(",")
          .some((p) => ["TRIGGER", "ALL PRIVILEGES"].includes(p.trim().toUpperCase()))
      );
    }),
  );
  fail(!triggerVisible, "task_compatibility_trigger_metadata_visibility_unverified");
  await assertTaskHistoryWritersDrained(db);
  const [[settings]] = await db.query(
    "SELECT @@session.autocommit autocommit,@@session.foreign_key_checks fk_checks",
  );
  fail(
    Number(settings?.autocommit) !== 1 || Number(settings?.fk_checks) !== 1,
    "task_compatibility_session_not_pristine",
  );
  const tables = [...new Set([...taskExecutionTables, ...plan.retained_tables])];
  let state = await catalog(db, tables);
  pristine(state, pristineSchema, plan, tables);
  // Precompile every metadata transition before the first irreversible DDL.
  let projected = state;
  for (const sql of plan.forward_statements) {
    assertTaskCompatibilityMysql57Statement(sql);
    projected = advance(projected, sql);
  }
  const before = await captureTaskCompatibilityPreservation(db, {
    evidenceRoot,
    assertFence,
    stage: "before",
  });
  if (mode === "verify")
    return {
      status: "verified_pristine_only",
      schema_sha256: plan.schema_sha256,
      statements: plan.forward_statements.length,
      before,
    };
  const records = [];
  const append = async (record) => {
    await journal.append(record);
    records.push(record);
    fail(!same(await journal.read(), records), "task_compatibility_journal_readback_mismatch");
  };
  let completed = 0,
    uncertain = null;
  try {
    await append({
      kind: "begin",
      schema_sha256: plan.schema_sha256,
      forward_sha256: hash(plan.forward_statements),
      before,
    });
    for (const [index, sql] of plan.forward_statements.entries()) {
      await assertFence();
      uncertain = index;
      await append({ kind: "started", index, sha256: hash(sql) });
      await executeMigrationStatement((value) => db.query(value), sql, { retryDelaysMs: [] });
      await assertFence();
      state = advance(state, sql);
      const observed = await catalog(db, tables);
      fail(
        !same(normalized(state), normalized(observed)),
        "task_compatibility_step_readback_mismatch",
      );
      await append({
        kind: "verified",
        index,
        sha256: hash(sql),
        metadata_sha256: hash(normalized(observed)),
      });
      completed++;
      uncertain = null;
    }
    await assertTaskHistoryCompatibilityInstalled(db, plan, pristineSchema);
    const after = await captureTaskCompatibilityPreservation(db, {
      evidenceRoot,
      assertFence,
      stage: "after",
    });
    const preservation = compareTaskCompatibilityPreservation(before, after);
    await assertFence();
    const result = {
      status: "compatibility_verified",
      schema_sha256: plan.schema_sha256,
      completed_steps: completed,
      preservation,
    };
    await append({ kind: "complete", ...result });
    return result;
  } catch (cause) {
    const error = new Error("task_compatibility_stopped_no_automatic_replay", { cause });
    error.completed_steps = completed;
    error.uncertain_step = uncertain;
    throw error;
  }
}
