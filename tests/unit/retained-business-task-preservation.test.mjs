import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { buildApp } from "../../apps/api/dist/app.js";
import { BusinessTaskService } from "../../apps/api/dist/business-task-service.js";
import {
  evidenceQueryFixture,
  ids,
  id,
} from "../helpers/evidence-lineage-query-fixture.mjs";
import { retainedTaskLinks } from "../../scripts/lib/collection-task-provenance-plan.mjs";

const built = await build({
  entryPoints: [resolve("apps/api/src/mysql-business-task-repository.ts")],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  packages: "external",
  logLevel: "silent",
  plugins: [
    {
      name: "business-source",
      setup(b) {
        b.onResolve(
          { filter: /^\.\/(business-task-service|api-foundation)\.js$/ },
          ({ path }) => ({
            path: pathToFileURL(resolve("apps/api/dist", path)).href,
            external: true,
          }),
        );
        b.onLoad(
          { filter: /mysql-business-task-repository\.ts$/ },
          async ({ path }) => ({
            contents: await readFile(
              process.env.SCOUTOPS_BUSINESS_TASK_SOURCE || path,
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
const { MySqlBusinessTaskRepository } = await import(
  "data:text/javascript;base64," +
    Buffer.from(
      code + "\n//# sourceURL=scoutops-retained-business-task-fixture.mjs\n",
    ).toString("base64")
);
const task = id(40),
  comment = id(41),
  event = id(42),
  former = id(43),
  now = new Date("2026-11-30T12:00:00Z");
function fixture() {
  const f = evidenceQueryFixture();
  f.sql
    .exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY,account_id TEXT,title TEXT,description TEXT,status TEXT,priority TEXT,
    assignee_id TEXT,source_type TEXT,source_ref_id TEXT,collection_task_id TEXT REFERENCES collection_tasks(id) ON DELETE SET NULL,
    historical_collection_task_id TEXT,due_at TEXT,completed_at TEXT,progress_percent INTEGER,progress_note TEXT,version INTEGER,
    created_by TEXT,created_at TEXT,updated_at TEXT,deleted_at TEXT);
    CREATE TABLE task_comments(id TEXT PRIMARY KEY,task_id TEXT REFERENCES tasks(id),body TEXT,created_by TEXT,created_at TEXT);
    CREATE TABLE task_events(id TEXT PRIMARY KEY,task_id TEXT REFERENCES tasks(id),event_type TEXT,actor_id TEXT,payload_json TEXT,created_at TEXT);
    CREATE TABLE task_operations(id TEXT PRIMARY KEY,actor_id TEXT,route_key TEXT,idempotency_key TEXT,task_id TEXT,result_json TEXT);`);
  f.insert("tasks", {
    id: task,
    account_id: ids.account,
    title: "Original business task",
    description: "Original description",
    status: "in_progress",
    priority: "normal",
    assignee_id: former,
    source_type: "manual",
    source_ref_id: null,
    collection_task_id: ids.task,
    historical_collection_task_id: ids.task,
    due_at: null,
    completed_at: null,
    progress_percent: 42,
    progress_note: "Original progress",
    version: 4,
    created_by: former,
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    deleted_at: null,
  });
  f.insert("task_comments", {
    id: comment,
    task_id: task,
    body: "Original comment",
    created_by: former,
    created_at: now.toISOString(),
  });
  f.insert("task_events", {
    id: event,
    task_id: task,
    event_type: "task.progress",
    actor_id: former,
    payload_json: '{"progress_percent":42}',
    created_at: now.toISOString(),
  });
  for (const [table, key] of [
    ["tasks", task],
    ["task_comments", comment],
    ["task_events", event],
  ])
    f.insert("account_owned_records", {
      source_table: table,
      source_id: key,
      account_id: ids.account,
      reason: "exclusive_owner",
    });
  const receipt = {
    id: task,
    status: "in_progress",
    version: 4,
    progress_percent: 42,
  };
  for (const route of ["action", "update"])
    f.insert("task_operations", {
      id: "receipt-" + route,
      actor_id: ids.account,
      route_key: route,
      idempotency_key: "original-key",
      task_id: task,
      result_json: JSON.stringify(receipt),
    });
  const calls = [];
  f.sql.function("fixture_now", () => now.toISOString());
  const db = {
    async query(sql, args = []) {
      calls.push(sql);
      if (sql.startsWith("SHOW COLUMNS FROM tasks"))
        return [[{ Field: "account_id" }]];
      const query = sql
        .replace(/\s+(FOR UPDATE|LOCK IN SHARE MODE)\s*$/i, "")
        .replaceAll("NOW(3)", "fixture_now()");
      return [f.sql.prepare(query).all(...args)];
    },
    async beginTransaction() {
      calls.push("BEGIN");
      f.sql.exec("BEGIN");
    },
    async commit() {
      calls.push("COMMIT");
      f.sql.exec("COMMIT");
    },
    async rollback() {
      calls.push("ROLLBACK");
      f.sql.exec("ROLLBACK");
    },
    release() {},
  };
  db.getConnection = async () => db;
  return {
    ...f,
    calls,
    receipt,
    repo: new MySqlBusinessTaskRepository(db, () => now),
  };
}
const input = {
  accountId: ids.account,
  taskId: task,
  page: 1,
  pageSize: 10,
  sort: "created_desc",
};

test("native business list/detail/comments/progress survive collection deletion without inventing a live task", async () => {
  const f = fixture();
  try {
    const before = await f.repo.detail(input);
    f.removeTasks();
    const after = await f.repo.detail(input);
    assert.equal(after.collection_task_id, null);
    assert.equal(before.collection_task_id, ids.task);
    assert.deepEqual({ ...after, collection_task_id: ids.task }, before);
    assert.equal(after.assignee_id, former);
    assert.equal(after.progress_percent, 42);
    assert.equal(after.comments[0].created_by, former);
    assert.equal(after.events[0].actor_id, former);
    const list = await f.repo.list(input);
    assert.equal(list.total, 1);
    assert.equal(list.items[0].id, task);
    assert.equal(
      f.sql.prepare("SELECT historical_collection_task_id FROM tasks").get()
        .historical_collection_task_id,
      ids.task,
    );
    assert.equal(
      f.calls.some((sql) =>
        /\bJOIN collection_tasks\b|\b(INSERT|UPDATE|DELETE)\b/.test(sql),
      ),
      false,
    );
  } finally {
    f.close();
  }
});

test("owner, sealed reason and child ownership remain enforced after removal", async () => {
  const f = fixture();
  try {
    f.removeTasks();
    f.insert("task_comments", {
      id: id(51),
      task_id: task,
      body: "Foreign comment",
      created_by: ids.other,
      created_at: now.toISOString(),
    });
    f.insert("account_owned_records", {
      source_table: "task_comments",
      source_id: id(51),
      account_id: ids.other,
      reason: "exclusive_owner",
    });
    assert.equal((await f.repo.detail(input)).comments.length, 1);
    await assert.rejects(f.repo.detail({ ...input, accountId: ids.other }), {
      code: "task_not_found",
    });
    f.sql.exec(`UPDATE tasks SET account_id='${ids.other}'`);
    assert.equal((await f.repo.list(input)).total, 0);
    await assert.rejects(f.repo.detail(input), { code: "task_not_found" });
    f.sql.exec(
      `UPDATE tasks SET account_id='${ids.account}';UPDATE account_owned_records SET reason='shared' WHERE source_table='tasks';UPDATE account_ownership_cutover SET primary_account_id='${ids.other}'`,
    );
    await assert.rejects(f.repo.detail(input), { code: "task_not_found" });
  } finally {
    f.close();
  }
});

test("assignee summary and idempotent own operation receipts survive; no business mutations are replayed", async () => {
  const f = fixture();
  try {
    f.sql.exec(`UPDATE tasks SET assignee_id='${ids.account}'`);
    f.removeTasks();
    const snapshot = () =>
      JSON.stringify(
        ["tasks", "task_comments", "task_events", "task_operations"].map(
          (table) => f.sql.prepare(`SELECT * FROM ${table} ORDER BY id`).all(),
        ),
      );
    const original = snapshot();
    const summary = await f.repo.summary(input);
    assert.equal(summary.in_progress, 1);
    assert.equal(summary.overdue, 0);
    for (const route of ["action", "update"]) {
      const result = await f.repo[route]({
        accountOwnedMutation: true,
        actorId: ids.account,
        taskId: task,
        route,
        idempotencyKey: "original-key",
        value: {
          action: "progress",
          progress_percent: 42,
          expected_version: 4,
        },
      });
      assert.deepEqual(result, f.receipt);
    }
    assert.equal(
      f.calls.some((sql) => /^\s*(INSERT|UPDATE|DELETE)\b/.test(sql)),
      false,
    );
    assert.equal(snapshot(), original);
  } finally {
    f.close();
  }
});

for (const method of ["action", "comment", "update", "remove"])
  test(`foreign ${method} stays denied before looking up operation receipts`, async () => {
    const f = fixture();
    try {
      f.removeTasks();
      await assert.rejects(
        f.repo[method]({
          accountOwnedMutation: true,
          actorId: ids.other,
          taskId: task,
          route: method,
          idempotencyKey: "original-key",
          value: { expected_version: 4 },
          body: "Denied",
        }),
        { code: "task_not_found" },
      );
      assert.equal(f.calls.at(-1), "ROLLBACK");
      assert.equal(
        f.calls.some(
          (sql) =>
            sql.includes("FROM task_operations") ||
            /^\s*(INSERT|UPDATE|DELETE)\b/.test(sql),
        ),
        false,
      );
    } finally {
      f.close();
    }
  });

test("real account task HTTP keeps own detail/list and denies cross-account or retired create route", async () => {
  const f = fixture();
  f.removeTasks();
  const app = buildApp({
    businessTasks: {
      accountReadRehearsal: true,
      secureCookie: false,
      webOrigin: "http://127.0.0.1:5173",
      service: new BusinessTaskService(f.repo),
      auth: {
        authenticate: async (actor) => ({
          user: { id: actor, email_verified_at: now },
        }),
      },
      authorization: { resolveSession: () => assert.fail("legacy scope") },
    },
  });
  try {
    const request = (path, account = ids.account) =>
      app.inject({
        url: "/api/v1/tasks" + path,
        headers: { cookie: "scoutops_session=" + account },
      });
    const detail = await request("/" + task);
    assert.equal(detail.statusCode, 200, detail.body);
    assert.equal(detail.json().data.collection_task_id, null);
    assert.equal((await request("?page=1&page_size=10")).json().meta.total, 1);
    assert.equal((await request("/" + task, ids.other)).statusCode, 404);
    assert.equal(app.hasRoute({ method: "POST", url: "/api/v1/tasks" }), false);
  } finally {
    await app.close();
    f.close();
  }
});

test("retained FK evidence matrix covers the exact17 relations without granting formal execution", async () => {
  const matrix = JSON.parse(
    await readFile("docs/collection-task-preservation-gates.json", "utf8"),
  );
  assert.equal(matrix.complete, false);
  assert.equal(matrix.production_executable, false);
  assert.deepEqual(matrix.deletion_statements, []);
  const key = (x) => [x.table, x.column, x.parent].join(":");
  assert.deepEqual(
    matrix.links.map(key).sort(),
    retainedTaskLinks
      .map(([table, column, parent]) => key({ table, column, parent }))
      .sort(),
  );
  for (const row of matrix.links) {
    assert.equal(row.historical_column, "historical_" + row.column);
    assert.ok(row.boundary.length > 20);
    for (const path of [...row.sourceFiles, ...row.testFiles])
      assert.ok((await readFile(path)).length > 0, path);
  }
  assert.ok(matrix.remaining_global_gates.length > 0);
});
