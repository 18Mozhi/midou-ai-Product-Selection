import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { buildApp } from "../../apps/api/dist/app.js";
import {
  evidenceQueryFixture,
  ids,
  id,
} from "../helpers/evidence-lineage-query-fixture.mjs";

const built = await build({
  entryPoints: [resolve("apps/api/src/erp-product-import-service.ts")],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  packages: "external",
  logLevel: "silent",
  plugins: [
    {
      name: "erp-history-source",
      setup(b) {
        // Share the real error class with buildApp's compiled route/error handler.
        b.onResolve({ filter: /^\.\/api-foundation\.js$/ }, () => ({
          path: pathToFileURL(resolve("apps/api/dist/api-foundation.js")).href,
          external: true,
        }));
        b.onLoad(
          { filter: /erp-product-import-service\.ts$/ },
          async ({ path }) => ({
            contents: await readFile(
              process.env.SCOUTOPS_ERP_IMPORT_SOURCE || path,
              "utf8",
            ),
            loader: "ts",
            resolveDir: dirname(path),
          }),
        );
      },
    },
  ],
});
const code = built.outputFiles[0].text.replace(
  /from "(@scoutops\/[^\"]+)"/g,
  (_, name) => "from " + JSON.stringify(import.meta.resolve(name)),
);
const { ErpProductImportService } = await import(
  "data:text/javascript;base64," +
    Buffer.from(
      code + "\n//# sourceURL=scoutops-erp-history-fixture.mjs\n",
    ).toString("base64")
);

function fixture() {
  const f = evidenceQueryFixture();
  f.sql
    .exec(`CREATE TABLE erp_product_import_operations(id TEXT PRIMARY KEY,actor_id TEXT,idempotency_key TEXT,
    task_id TEXT REFERENCES collection_tasks(id) ON DELETE SET NULL,historical_task_id TEXT,result_json TEXT,request_id TEXT,trace_id TEXT);`);
  const result = {
    task_id: ids.task,
    received_count: 2,
    imported_count: 2,
    deduplicated_count: 0,
    opportunity_count: 2,
    competitor_count: 0,
    sourcing_search_count: 0,
    status: "succeeded",
  };
  f.insert("erp_product_import_operations", {
    id: id(30),
    actor_id: ids.account,
    idempotency_key: "original-key",
    task_id: ids.task,
    historical_task_id: ids.task,
    result_json: JSON.stringify(result),
    request_id: "original-request",
    trace_id: "original-trace",
  });
  const calls = [];
  let metadata = [
    {
      Field: "task_id",
      Type: "char(36)",
      Null: "YES",
      Collation: "ascii_general_ci",
    },
    {
      Field: "historical_task_id",
      Type: "char(36)",
      Null: "YES",
      Collation: "ascii_general_ci",
    },
  ];
  const c = {
    beginTransaction: async () => {
      calls.push("BEGIN");
      f.sql.exec("BEGIN");
    },
    commit: async () => {
      calls.push("COMMIT");
      f.sql.exec("COMMIT");
    },
    rollback: async () => {
      calls.push("ROLLBACK");
      f.sql.exec("ROLLBACK");
    },
    release() {},
    async query(sql, args = []) {
      calls.push(sql);
      if (
        sql.startsWith("SHOW FULL COLUMNS FROM erp_product_import_operations")
      )
        return [metadata];
      if (sql.startsWith("SHOW COLUMNS FROM collection_tasks"))
        return [[{ Field: "account_id" }]];
      return [
        f.sql
          .prepare(sql.replace(/\s+LOCK IN SHARE MODE\s*$/i, ""))
          .all(...args),
      ];
    },
  };
  const service = new ErpProductImportService(
    { getConnection: async () => c },
    "unused-no-file-write",
    1024,
  );
  const context = { actorId: ids.account, idempotencyKey: "original-key" };
  return {
    ...f,
    result,
    calls,
    service,
    context,
    setMetadata: (v) => (metadata = v),
    run: () => service.replayAccountImport(context),
  };
}

test("account ERP returns the exact original receipt after original task deletion with no import or writes", async () => {
  const f = fixture();
  try {
    const before = await f.run();
    assert.deepEqual(before, f.result);
    const original = f.sql
      .prepare(
        "SELECT result_json,request_id,trace_id FROM erp_product_import_operations",
      )
      .get();
    f.removeTasks();
    assert.equal(
      f.sql.prepare("SELECT task_id FROM erp_product_import_operations").get()
        .task_id,
      null,
    );
    assert.deepEqual(await f.run(), before);
    assert.deepEqual(
      f.sql
        .prepare(
          "SELECT result_json,request_id,trace_id FROM erp_product_import_operations",
        )
        .get(),
      original,
    );
    assert.equal(
      f.sql.prepare("SELECT COUNT(*) n FROM collection_tasks").get().n,
      0,
    );
    assert.equal(
      f.calls.some((sql) => /\b(INSERT|UPDATE|DELETE)\b/.test(sql)),
      false,
    );
  } finally {
    f.close();
  }
});

for (const [name, sql] of [
  [
    "missing retained owner",
    "DELETE FROM account_owned_records WHERE source_table='collection_tasks'",
  ],
  [
    "foreign retained owner",
    `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='collection_tasks'`,
  ],
  [
    "invalid ownership reason",
    "UPDATE account_owned_records SET reason='unknown' WHERE source_table='collection_tasks'",
  ],
  [
    "shared outside primary",
    `UPDATE account_owned_records SET reason='shared' WHERE source_table='collection_tasks'; UPDATE account_ownership_cutover SET primary_account_id='${ids.other}'`,
  ],
  [
    "missing history",
    "UPDATE erp_product_import_operations SET historical_task_id=NULL",
  ],
  [
    "changed stored result",
    `UPDATE erp_product_import_operations SET result_json='{"task_id":"${id(99)}"}'`,
  ],
])
  test(`ERP retained receipt refuses ${name}`, async () => {
    const f = fixture();
    try {
      f.removeTasks();
      f.sql.exec(sql);
      await assert.rejects(f.run(), /erp_product_import_idempotency_conflict/);
      assert.equal(f.calls.at(-1), "ROLLBACK");
      assert.equal(
        f.sql.prepare("SELECT COUNT(*) n FROM collection_tasks").get().n,
        0,
      );
    } finally {
      f.close();
    }
  });

test("existing foreign parent or conflicting original pointer cannot hide behind history", async () => {
  for (const mode of ["foreign_parent", "different_pointer"]) {
    const f = fixture();
    try {
      if (mode === "foreign_parent") {
        f.removeTasks();
        f.insert("collection_tasks", { id: ids.task, account_id: ids.other });
      } else
        f.sql.exec(
          `UPDATE erp_product_import_operations SET historical_task_id='${id(99)}'`,
        );
      await assert.rejects(f.run(), /erp_product_import_idempotency_conflict/);
    } finally {
      f.close();
    }
  }
});
for (const [name, metadata] of [
  [
    "missing live column",
    [
      {
        Field: "historical_task_id",
        Type: "char(36)",
        Null: "YES",
        Collation: "ascii_general_ci",
      },
    ],
  ],
  [
    "non-nullable live column",
    [
      {
        Field: "task_id",
        Type: "char(36)",
        Null: "NO",
        Collation: "ascii_general_ci",
      },
      {
        Field: "historical_task_id",
        Type: "char(36)",
        Null: "YES",
        Collation: "ascii_general_ci",
      },
    ],
  ],
  [
    "wrong history type",
    [
      {
        Field: "task_id",
        Type: "char(36)",
        Null: "YES",
        Collation: "ascii_general_ci",
      },
      {
        Field: "historical_task_id",
        Type: "varchar(36)",
        Null: "YES",
        Collation: "ascii_general_ci",
      },
    ],
  ],
  [
    "wrong history charset",
    [
      {
        Field: "task_id",
        Type: "char(36)",
        Null: "YES",
        Collation: "ascii_general_ci",
      },
      {
        Field: "historical_task_id",
        Type: "char(36)",
        Null: "YES",
        Collation: "utf8mb4_general_ci",
      },
    ],
  ],
])
  test(`ERP history capability fails closed: ${name}`, async () => {
    const f = fixture();
    try {
      f.setMetadata(metadata);
      await assert.rejects(f.run(), /erp_import_history_schema_incomplete/);
      assert.equal(f.calls.at(-1), "ROLLBACK");
    } finally {
      f.close();
    }
  });

test("uninstalled history keeps old query path and sealed-cutover guard", async () => {
  const f = fixture();
  try {
    f.setMetadata([]);
    assert.deepEqual(await f.run(), f.result);
    assert.ok(
      f.calls.some((s) =>
        s.includes("JOIN collection_tasks t ON t.id=o.task_id"),
      ),
    );
    f.sql.exec("UPDATE account_ownership_cutover SET contract_version=24");
    await assert.rejects(f.run(), { code: "account_ownership_not_ready" });
  } finally {
    f.close();
  }
});

test("real account HTTP receipt still returns 201 after deletion; foreign/unknown/unverified cannot import", async () => {
  const f = fixture();
  let actor = ids.account,
    verified = true;
  f.removeTasks();
  const app = buildApp({
    erpProductImport: {
      accountReadRehearsal: true,
      secureCookie: false,
      webOrigin: "http://127.0.0.1:5173",
      auth: {
        authenticate: async () => ({
          user: { id: actor, email_verified_at: verified ? new Date() : null },
        }),
      },
      authorization: {
        resolveSession: () => assert.fail("legacy session"),
        authorize: () => assert.fail("legacy authorization"),
      },
      service: f.service,
    },
  });
  const call = (key = "original-key") =>
    app.inject({
      method: "POST",
      url: "/api/v1/imports/erp-products",
      headers: {
        origin: "http://127.0.0.1:5173",
        cookie: "scoutops_session=fixture",
        "idempotency-key": key,
      },
      payload: { actor_id: ids.other, organization_id: "ignored", items: [] },
    });
  try {
    const own = await call();
    assert.equal(own.statusCode, 201, own.body);
    assert.deepEqual(own.json().data, f.result);
    actor = ids.other;
    assert.equal((await call()).statusCode, 503);
    actor = ids.account;
    assert.equal((await call("unknown-key")).statusCode, 503);
    verified = false;
    assert.equal((await call()).statusCode, 403);
    verified = true;
    f.sql.exec(
      `UPDATE account_owned_records SET account_id='${ids.other}' WHERE source_table='collection_tasks'`,
    );
    assert.equal((await call()).statusCode, 409);
    assert.equal(
      f.calls.some((sql) => /\b(INSERT|UPDATE|DELETE)\b/.test(sql)),
      false,
    );
  } finally {
    await app.close();
    f.close();
  }
});
