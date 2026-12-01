import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { accountScopeSourceNames } from "../../scripts/stage-account-scope-retirement.mjs";
import {
  interpretRuntimeOwnershipHistory,
  runtimeNativeOwnershipSql,
  verifyAccountRuntimeOwnership,
} from "../../scripts/lib/account-runtime-ownership.mjs";

function historical() {
  const tables = Object.fromEntries(
    accountScopeSourceNames
      .filter((t) => t !== "outbox_events")
      .map((t) => [t, { source_rows: "0", staged_rows: "0", missing_original: "0" }]),
  );
  return {
    status: "blocked",
    receipt_count: "0",
    sealed_count: "0",
    ledger_count: "0",
    unmatched_ledger_rows: "0",
    invalid_ledger_rows: "0",
    wrong_primary_rows: "0",
    tenancy_schema: { status: "retired" },
    selective_outbox: { staged_rows: "0", missing_original: "0" },
    domains: { all: tables },
    supplemental_tables: {},
    evidence_ownership: {
      raw_evidence: { checked: "0", invalid: "0" },
      normalized_records: { checked: "0", invalid: "0" },
    },
    collection_task_ownership: { checked: "0", invalid: "0" },
    business_task_ownership: { checked: "0", invalid: "0" },
    competitor_ownership: { checked: "0", invalid: "0", invalid_references: "0" },
    opportunity_ownership: { checked: "0", invalid: "0", invalid_references: "0" },
    trend_topic_ownership: { checked: "0", invalid: "0" },
    rule_ownership: Object.fromEntries(
      [
        "score_rules",
        "cost_rules",
        "trend_monitoring_rules",
        "competitor_monitor_rules",
        "automation_rules",
      ].map((t) => [t, { layout: "account", checked: "0", invalid: "0" }]),
    ),
    cost_approval_ownership: { checked: "0", invalid: "0" },
    quote_references: {
      supplier_quotes: { checked: "0", invalid: "0" },
      sourcing_comparisons: { checked: "0", invalid: "0" },
    },
    fx_evidence: {
      checked: "0",
      missing_evidence: "0",
      provider_mismatch: "0",
      inaccessible_evidence: "0",
    },
  };
}
test("native growth explains only mandatory-staging failures, never grants native validation", () => {
  const old = historical();
  old.domains.all.collection_tasks.source_rows = "1";
  old.collection_task_ownership = { checked: "1", invalid: "1" };
  old.ledger_count = old.unmatched_ledger_rows = "1";
  const result = interpretRuntimeOwnershipHistory(old, [
    { source_table: "collection_tasks", rows: "1" },
  ]);
  assert.equal(result.status, "historical_subset_verified");
  assert.equal(result.additions.collection_tasks, "1");
  assert.notEqual(result.status, "runtime_ownership_verified");
  old.collection_task_ownership.invalid = "2";
  assert.equal(
    interpretRuntimeOwnershipHistory(old, [{ source_table: "collection_tasks", rows: "1" }]).status,
    "blocked",
  );
});
test("missing historical row, changed primary or unregistered ledger is never waived", () => {
  for (const mutate of [
    (x) => {
      x.domains.all.raw_evidence.missing_original = "1";
    },
    (x) => {
      x.wrong_primary_rows = "1";
    },
    (x) => {
      x.invalid_ledger_rows = "1";
    },
    (x) => {
      x.receipt_count = "1";
    },
    (x) => {
      x.competitor_ownership.invalid_references = "1";
    },
  ]) {
    const old = historical();
    mutate(old);
    assert.equal(interpretRuntimeOwnershipHistory(old, []).status, "blocked");
  }
  assert.equal(
    interpretRuntimeOwnershipHistory(historical(), [{ source_table: "invented_table", rows: 1 }])
      .status,
    "blocked",
  );
  assert.throws(
    () => interpretRuntimeOwnershipHistory({ ...historical(), ledger_count: -1 }, []),
    /invalid_count/,
  );
});

test("a real native entity without a ledger is not explained away as normal growth", () => {
  const old = historical();
  old.domains.all.collection_tasks.source_rows = "1";
  old.collection_task_ownership = { checked: "1", invalid: "1" };
  const result = interpretRuntimeOwnershipHistory(old, []);
  assert.equal(result.status, "blocked");
  assert.ok(result.failures.includes("unowned_or_stray_row:collection_tasks"));
});

function fixture(tables) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE account_owned_records(source_table TEXT,source_id TEXT,account_id TEXT,reason TEXT,PRIMARY KEY(source_table,source_id));
    CREATE TABLE account_retirement_records(run_id TEXT,source_table TEXT,source_id TEXT);
    CREATE TABLE account_ownership_cutover(slot TEXT,contract_version INTEGER,primary_account_id TEXT);
    INSERT INTO account_ownership_cutover VALUES ('current',25,'owner');`);
  for (const [name, cols] of Object.entries(tables)) db.exec(`CREATE TABLE ${name}(${cols});`);
  db.function("UNHEX", (s) => Buffer.from(s, "hex"));
  db.function("REPEAT", (s, n) => s.repeat(n));
  const own = (table, id, owner = "owner", reason = "exclusive_owner") =>
    db.prepare("INSERT INTO account_owned_records VALUES (?,?,?,?)").run(table, id, owner, reason);
  const run = (table) => {
    const columns = db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((x) => x.name);
    const mysql = runtimeNativeOwnershipSql(table, columns);
    assert.match(mysql, /^SELECT/);
    // Explicit SQLite dialect adapter only: MySQL's null-safe equals and BINARY dispatch.
    const sql = mysql.replaceAll("<=>", " IS ").replaceAll("BINARY ", "");
    return { ...db.prepare(sql).get("sealed-run") };
  };
  return { db, own, run };
}
test("native inherited task event requires the real parent ledger, not actor identity", () => {
  const f = fixture({
    collection_task_events: "id TEXT PRIMARY KEY,task_id TEXT,actor_id TEXT",
    collection_tasks: "id TEXT PRIMARY KEY",
  });
  try {
    f.db.exec(
      "INSERT INTO collection_task_events VALUES ('event','task','unrelated-actor');INSERT INTO collection_tasks VALUES ('task');",
    );
    f.own("collection_task_events", "event");
    f.own("collection_tasks", "task");
    assert.deepEqual(f.run("collection_task_events"), { checked: 1, invalid: 0 });
    f.db.exec(
      "UPDATE account_owned_records SET account_id='other' WHERE source_table='collection_tasks'",
    );
    assert.equal(f.run("collection_task_events").invalid, 1);
    f.db.exec("DELETE FROM collection_tasks");
    assert.equal(f.run("collection_task_events").invalid, 1);
  } finally {
    f.db.close();
  }
});
test("sealed event is excluded only from native scan, not from historical verification", () => {
  const f = fixture({
    collection_task_events: "id TEXT PRIMARY KEY,task_id TEXT",
    collection_tasks: "id TEXT PRIMARY KEY",
  });
  try {
    f.db.exec(
      "INSERT INTO collection_task_events VALUES ('old','missing');INSERT INTO account_retirement_records VALUES ('sealed-run','collection_task_events','old');",
    );
    assert.equal(f.run("collection_task_events").checked, 0);
    const old = historical();
    old.domains.all.collection_task_events.missing_original = "1";
    assert.equal(interpretRuntimeOwnershipHistory(old, []).status, "blocked");
  } finally {
    f.db.close();
  }
});
test("native task direct account cannot be replaced by creator or primary fallback", () => {
  const f = fixture({
    collection_tasks: "id TEXT PRIMARY KEY,account_id TEXT,replay_of_task_id TEXT,created_by TEXT",
  });
  try {
    f.db.exec("INSERT INTO collection_tasks VALUES ('task','owner',NULL,'other');");
    f.own("collection_tasks", "task");
    assert.equal(f.run("collection_tasks").invalid, 0);
    f.db.exec("UPDATE collection_tasks SET account_id='other'");
    assert.equal(f.run("collection_tasks").invalid, 1);
    f.db.exec("UPDATE collection_tasks SET account_id=NULL");
    assert.equal(f.run("collection_tasks").invalid, 1);
  } finally {
    f.db.close();
  }
});
test("competitor event preserves explicit negative discriminator dispatch", () => {
  const f = fixture({
    competitor_events: "id TEXT PRIMARY KEY,competitor_id TEXT,event_type TEXT",
    competitors: "id TEXT PRIMARY KEY",
    competitor_monitor_rules: "id TEXT PRIMARY KEY",
  });
  try {
    f.db.exec(
      "INSERT INTO competitor_events VALUES ('event','parent','competitor.snapshot.created');INSERT INTO competitors VALUES ('parent');",
    );
    f.own("competitor_events", "event");
    f.own("competitors", "parent");
    assert.equal(f.run("competitor_events").invalid, 0);
    f.db.exec("UPDATE competitor_events SET event_type='competitor.rule.created'");
    assert.equal(f.run("competitor_events").invalid, 1);
    f.db.exec("INSERT INTO competitor_monitor_rules VALUES ('parent')");
    f.own("competitor_monitor_rules", "parent");
    assert.equal(f.run("competitor_events").invalid, 0);
  } finally {
    f.db.close();
  }
});
test("manifest union accepts one actual selection parent and rejects cross-owner collision", () => {
  const f = fixture({
    tasks:
      "id TEXT PRIMARY KEY,account_id TEXT,collection_task_id TEXT,source_ref_id TEXT,source_type TEXT",
    collection_tasks: "id TEXT PRIMARY KEY",
    sourcing_purchase_tasks: "id TEXT PRIMARY KEY",
    opportunities: "id TEXT PRIMARY KEY",
    opportunity_decisions: "id TEXT PRIMARY KEY",
    competitor_changes: "id TEXT PRIMARY KEY",
    selection_journeys: "id TEXT PRIMARY KEY",
    automation_executions: "id TEXT PRIMARY KEY",
  });
  try {
    f.db.exec(
      "INSERT INTO tasks VALUES ('task','owner',NULL,'parent','selection_verification');INSERT INTO selection_journeys VALUES ('parent');",
    );
    f.own("tasks", "task");
    f.own("selection_journeys", "parent");
    assert.equal(f.run("tasks").invalid, 0);
    f.db.exec("INSERT INTO opportunities VALUES ('parent')");
    f.own("opportunities", "parent", "other");
    assert.equal(f.run("tasks").invalid, 1);
  } finally {
    f.db.close();
  }
});
test("native raw evidence preserves zero namespace and exact query/provider/task chain", () => {
  const f = fixture({
    raw_evidence:
      "id TEXT PRIMARY KEY,account_id TEXT,history_chain BLOB,collection_task_id TEXT,collection_subquery_id TEXT,file_asset_id TEXT,provider_id TEXT",
    collection_tasks: "id TEXT PRIMARY KEY,account_id TEXT",
    collection_subqueries: "id TEXT PRIMARY KEY,task_id TEXT,provider_id TEXT",
    file_assets: "id TEXT PRIMARY KEY",
  });
  try {
    f.db.exec(
      "INSERT INTO collection_tasks VALUES ('task','owner');INSERT INTO collection_subqueries VALUES ('query','task','provider');INSERT INTO file_assets VALUES ('file');",
    );
    f.db
      .prepare("INSERT INTO raw_evidence VALUES ('raw','owner',?,'task','query','file','provider')")
      .run(Buffer.alloc(32));
    for (const [t, id] of [
      ["raw_evidence", "raw"],
      ["collection_tasks", "task"],
      ["collection_subqueries", "query"],
      ["file_assets", "file"],
    ])
      f.own(t, id);
    assert.equal(f.run("raw_evidence").invalid, 0);
    f.db.exec("UPDATE collection_subqueries SET provider_id='other'");
    assert.equal(f.run("raw_evidence").invalid, 1);
    f.db.exec("UPDATE collection_subqueries SET provider_id='provider'");
    f.db.prepare("UPDATE raw_evidence SET history_chain=?").run(Buffer.alloc(32, 1));
    assert.equal(f.run("raw_evidence").invalid, 1);
  } finally {
    f.db.close();
  }
});
test("unknown tables or missing writer fence fail before any audit query", async () => {
  assert.throws(() => runtimeNativeOwnershipSql("invented_table", ["id"]), /unknown_table/);
  await assert.rejects(
    verifyAccountRuntimeOwnership(
      {
        query() {
          throw Error("must not query");
        },
      },
      "run",
    ),
    /real_writer_fence_required/,
  );
});

test("selective native competitor delivery keeps unrelated generic rows out and validates exact parent chain", () => {
  const f = fixture({
    outbox_events: "id TEXT PRIMARY KEY,event_type TEXT,schema_version INTEGER,payload_json TEXT",
    competitor_outbox: "id TEXT PRIMARY KEY,event_type TEXT,aggregate_id TEXT",
    competitors: "id TEXT PRIMARY KEY,account_id TEXT",
    competitor_alerts: "id TEXT PRIMARY KEY,competitor_id TEXT,change_id TEXT",
    tasks: "id TEXT PRIMARY KEY,account_id TEXT,source_type TEXT,source_ref_id TEXT",
  });
  try {
    f.db.function("JSON_UNQUOTE", (v) => v);
    f.db.function("JSON_TYPE", (v) =>
      Number.isInteger(v) ? "INTEGER" : v == null ? null : "STRING",
    );
    f.db.exec(
      "INSERT INTO outbox_events VALUES ('unowned-generic','other.event',1,'{}');INSERT INTO competitors VALUES ('competitor','owner');INSERT INTO competitor_alerts VALUES ('delivery','competitor','change');INSERT INTO tasks VALUES ('task','owner','selection_verification','change');INSERT INTO competitor_outbox VALUES ('delivery','competitor.threshold.triggered','competitor');",
    );
    f.db
      .prepare("INSERT INTO outbox_events VALUES ('delivery','competitor.threshold.triggered',1,?)")
      .run(
        JSON.stringify({
          competitor_account_contract: 25,
          resource_type: "competitor",
          resource_id: "competitor",
          task_id: "task",
          change_id: "change",
        }),
      );
    f.own("outbox_events", "delivery");
    f.own("competitors", "competitor");
    assert.deepEqual(f.run("outbox_events"), { checked: 1, invalid: 0 });
    f.db.exec("UPDATE tasks SET account_id='other'");
    assert.equal(f.run("outbox_events").invalid, 1);
    f.db.exec(
      "UPDATE tasks SET account_id='owner';UPDATE outbox_events SET event_type='invented.delivery' WHERE id='delivery'",
    );
    assert.equal(f.run("outbox_events").invalid, 1);
  } finally {
    f.db.close();
  }
});
