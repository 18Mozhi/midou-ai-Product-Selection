import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const original = new URL("../../scripts/lib/account-runtime-ownership.mjs", import.meta.url);
const source = await readFile(process.env.RUNTIME_OWNERSHIP_SOURCE || original, "utf8");
const linked = source.replace(
  /from "(\.\.?\/[^\"]+)"/g,
  (_, name) => `from ${JSON.stringify(new URL(name, original).href)}`,
);
const { runtimeNativeOwnershipSql } = await import(
  "data:text/javascript;base64," + Buffer.from(linked).toString("base64")
);

function fixture(table) {
  const db = new DatabaseSync(":memory:");
  const trend = table === "trend_outbox";
  const parent = trend ? "trend_events" : "opportunity_events";
  const attributes =
    "event_type TEXT,resource_type TEXT,resource_id TEXT,request_id TEXT,trace_id TEXT";
  db.exec(`CREATE TABLE account_owned_records(source_table TEXT,source_id TEXT,account_id TEXT,reason TEXT);
    CREATE TABLE account_retirement_records(run_id TEXT,source_table TEXT,source_id TEXT);
    CREATE TABLE account_ownership_cutover(slot TEXT,contract_version INTEGER,primary_account_id TEXT);
    INSERT INTO account_ownership_cutover VALUES ('current',25,'owner');
    CREATE TABLE ${parent}(id TEXT PRIMARY KEY,${attributes});
    CREATE TABLE ${table}(id TEXT PRIMARY KEY,${trend ? "" : "event_id TEXT,"}${attributes});
    INSERT INTO ${parent} VALUES ('event','kind','resource','entity','request','trace');
    INSERT INTO ${table} VALUES ('${trend ? "event" : "delivery"}',${trend ? "" : "'event',"}'kind','resource','entity','request','trace');
    INSERT INTO account_owned_records VALUES ('${parent}','event','owner','exclusive_owner');
    INSERT INTO account_owned_records VALUES ('${table}','${trend ? "event" : "delivery"}','owner','exclusive_owner');`);
  const run = () => {
    const columns = db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => row.name);
    const sql = runtimeNativeOwnershipSql(table, columns)
      .replaceAll("<=>", " IS ")
      .replaceAll("BINARY ", "");
    return { ...db.prepare(sql).get("sealed-run") };
  };
  return { db, run, parent };
}

if (process.argv.includes("--observe")) {
  const observed = {};
  for (const table of ["trend_outbox", "opportunity_outbox"]) {
    const f = fixture(table);
    try {
      observed[table] = f.run();
    } finally {
      f.db.close();
    }
  }
  console.log(JSON.stringify(observed));
} else {
  for (const table of ["trend_outbox", "opportunity_outbox"]) {
    test(`${table}: missing native event columns fail closed`, () => {
      assert.throws(() => runtimeNativeOwnershipSql(table, ["id"]), /missing_outbox_event_column/);
    });
    test(`${table}: exact parent event and matching ledger are accepted`, () => {
      const f = fixture(table);
      try {
        assert.deepEqual(f.run(), { checked: 1, invalid: 0 });
      } finally {
        f.db.close();
      }
    });
    for (const field of ["event_type", "resource_type", "resource_id", "request_id", "trace_id"]) {
      test(`${table}: ${field} drift is rejected`, () => {
        const f = fixture(table);
        try {
          f.db.exec(`UPDATE ${table} SET ${field}='different'`);
          assert.equal(f.run().invalid, 1);
        } finally {
          f.db.close();
        }
      });
    }
    for (const problem of [
      "missing_event",
      "missing_ledger",
      "different_account",
      "wrong_event_key",
    ]) {
      test(`${table}: ${problem} cannot inherit ownership`, () => {
        const f = fixture(table);
        try {
          if (problem === "missing_event") f.db.exec(`DELETE FROM ${f.parent}`);
          if (problem === "missing_ledger")
            f.db.exec(`DELETE FROM account_owned_records WHERE source_table='${f.parent}'`);
          if (problem === "different_account")
            f.db.exec(
              `UPDATE account_owned_records SET account_id='other' WHERE source_table='${f.parent}'`,
            );
          if (problem === "wrong_event_key") f.db.exec(`UPDATE ${f.parent} SET id='other-event'`);
          assert.equal(f.run().invalid, 1);
        } finally {
          f.db.close();
        }
      });
    }
  }
}
