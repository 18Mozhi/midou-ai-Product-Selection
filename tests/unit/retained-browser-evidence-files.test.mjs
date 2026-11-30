import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  link,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { id } from "../helpers/evidence-lineage-query-fixture.mjs";
import { writeAccountEvidenceFile } from "@scoutops/storage";

const entry = resolve("scripts/verify-account-evidence-files.mjs");
const code = (
  await readFile(process.env.SCOUTOPS_BROWSER_FILE_CHECKER || entry, "utf8")
).replace(
  /from (["'])(\.[^"']+)\1/g,
  (_, q, rel) =>
    "from " + JSON.stringify(new URL(rel, pathToFileURL(entry)).href),
);
const { checkNativeAccountEvidenceFile, checkEvidenceFile } = await import(
  "data:text/javascript;base64," + Buffer.from(code).toString("base64")
);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const account = id(1),
  asset = id(7),
  task = id(4),
  query = id(5),
  job = id(10);

async function fixture(run) {
  const root = await mkdtemp(
    join(tmpdir(), "scoutops-browser-file-retention-"),
  );
  try {
    const bytes = Buffer.from(
      "<html><title>synthetic browser evidence</title></html>",
    );
    const row = {
      id: asset,
      account_id: account,
      relative_path: `accounts/${account}/evidence/${asset}/content.bin`,
      content_sha256: hash(bytes),
      size_bytes: String(bytes.length),
    };
    await writeAccountEvidenceFile(root, row.relative_path, bytes);
    await run({ root, row, bytes, path: join(root, row.relative_path) });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("browser DOM/screenshot asset bytes remain verifiable after synthetic candidate SET NULL cascades", async () => {
  await fixture(async ({ root, row, bytes, path }) => {
    const db = new DatabaseSync(":memory:");
    try {
      // Candidate FK semantics only, NOT execution of MySQL DDL or trigger bodies.
      db.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE collection_tasks(id TEXT PRIMARY KEY);
        CREATE TABLE collection_subqueries(id TEXT PRIMARY KEY,task_id TEXT REFERENCES collection_tasks(id) ON DELETE CASCADE);
        CREATE TABLE browser_collection_jobs(id TEXT PRIMARY KEY,collection_task_id TEXT REFERENCES collection_tasks(id) ON DELETE CASCADE);
        CREATE TABLE file_assets(id TEXT PRIMARY KEY,account_id TEXT,relative_path TEXT,content_sha256 TEXT,size_bytes TEXT);
        CREATE TABLE account_owned_records(source_table TEXT,source_id TEXT,account_id TEXT,PRIMARY KEY(source_table,source_id));
        CREATE TABLE browser_evidence_artifacts(id TEXT PRIMARY KEY,kind TEXT,provider_id TEXT,
          file_asset_id TEXT REFERENCES file_assets(id),
          collection_task_id TEXT REFERENCES collection_tasks(id) ON DELETE SET NULL,
          collection_subquery_id TEXT REFERENCES collection_subqueries(id) ON DELETE SET NULL,
          browser_job_id TEXT REFERENCES browser_collection_jobs(id) ON DELETE SET NULL,
          historical_collection_task_id TEXT,historical_collection_subquery_id TEXT,historical_browser_job_id TEXT);`);
      db.prepare("INSERT INTO collection_tasks VALUES(?)").run(task);
      db.prepare("INSERT INTO collection_subqueries VALUES(?,?)").run(
        query,
        task,
      );
      db.prepare("INSERT INTO browser_collection_jobs VALUES(?,?)").run(
        job,
        task,
      );
      db.prepare("INSERT INTO file_assets VALUES(?,?,?,?,?)").run(
        row.id,
        row.account_id,
        row.relative_path,
        row.content_sha256,
        row.size_bytes,
      );
      const screenshotBytes = Buffer.from([255, 216, 255, 217]); // Synthetic byte fixture, not parser/image acceptance.
      const screenshot = {
        id: id(8),
        account_id: account,
        relative_path: `accounts/${account}/evidence/${id(8)}/content.bin`,
        content_sha256: hash(screenshotBytes),
        size_bytes: String(screenshotBytes.length),
      };
      await writeAccountEvidenceFile(
        root,
        screenshot.relative_path,
        screenshotBytes,
      );
      db.prepare("INSERT INTO file_assets VALUES(?,?,?,?,?)").run(
        screenshot.id,
        account,
        screenshot.relative_path,
        screenshot.content_sha256,
        screenshot.size_bytes,
      );
      for (const [kind, n, file] of [
        ["dom_fragment", 11, row],
        ["screenshot", 12, screenshot],
      ]) {
        db.prepare(
          "INSERT INTO browser_evidence_artifacts VALUES(?,?,?,?,?,?,?,?,?,?)",
        ).run(id(n), kind, id(6), file.id, task, query, job, task, query, job);
        db.prepare("INSERT INTO account_owned_records VALUES(?,?,?)").run(
          "browser_evidence_artifacts",
          id(n),
          account,
        );
      }
      db.prepare("INSERT INTO account_owned_records VALUES(?,?,?)").run(
        "file_assets",
        asset,
        account,
      );
      db.prepare("INSERT INTO account_owned_records VALUES(?,?,?)").run(
        "file_assets",
        screenshot.id,
        account,
      );
      const assets = JSON.stringify(
        db.prepare("SELECT * FROM file_assets").all(),
      );
      const ownership = JSON.stringify(
        db
          .prepare(
            "SELECT * FROM account_owned_records ORDER BY source_table,source_id",
          )
          .all(),
      );
      assert.equal(
        await checkNativeAccountEvidenceFile(root, row, account),
        "verified",
      );
      db.prepare("DELETE FROM collection_tasks WHERE id=?").run(task);
      assert.equal(
        db.prepare("SELECT COUNT(*) n FROM browser_collection_jobs").get().n,
        0,
      );
      assert.equal(
        db.prepare("SELECT COUNT(*) n FROM collection_subqueries").get().n,
        0,
      );
      const retained = db
        .prepare("SELECT * FROM browser_evidence_artifacts ORDER BY id")
        .all();
      assert.equal(retained.length, 2);
      for (const a of retained) {
        assert.deepEqual(
          [a.collection_task_id, a.collection_subquery_id, a.browser_job_id],
          [null, null, null],
        );
        assert.deepEqual(
          [
            a.historical_collection_task_id,
            a.historical_collection_subquery_id,
            a.historical_browser_job_id,
          ],
          [task, query, job],
        );
      }
      assert.equal(
        JSON.stringify(db.prepare("SELECT * FROM file_assets").all()),
        assets,
      );
      assert.equal(
        JSON.stringify(
          db
            .prepare(
              "SELECT * FROM account_owned_records ORDER BY source_table,source_id",
            )
            .all(),
        ),
        ownership,
      );
      for (const file of db
        .prepare("SELECT * FROM file_assets ORDER BY id")
        .all())
        assert.equal(
          await checkNativeAccountEvidenceFile(root, file, account),
          "verified",
        );
      assert.deepEqual(await readFile(path), bytes);
      assert.deepEqual(
        await readFile(join(root, screenshot.relative_path)),
        screenshotBytes,
      );
    } finally {
      db.close();
    }
  });
});

for (const [name, change, expected] of [
  ["wrong expected account", (r) => [r, id(99)], "scope_path_mismatch"],
  ["missing expected account", (r) => [r, undefined], "scope_path_mismatch"],
  [
    "foreign native owner",
    (r) => [{ ...r, account_id: id(99) }, account],
    "scope_path_mismatch",
  ],
  [
    "foreign asset path",
    (r) => [
      { ...r, relative_path: r.relative_path.replace(asset, id(99)) },
      account,
    ],
    "scope_path_mismatch",
  ],
  [
    "traversal",
    (r) => [{ ...r, relative_path: "../content.bin" }, account],
    "scope_path_mismatch",
  ],
  [
    "absolute path",
    (r) => [{ ...r, relative_path: "C:\\content.bin" }, account],
    "scope_path_mismatch",
  ],
  [
    "invalid size",
    (r) => [{ ...r, size_bytes: "-1" }, account],
    "invalid_metadata",
  ],
  ["wrong size", (r) => [{ ...r, size_bytes: "1" }, account], "size_mismatch"],
  [
    "wrong hash",
    (r) => [{ ...r, content_sha256: "a".repeat(64) }, account],
    "hash_mismatch",
  ],
])
  test(`native browser file rejects ${name}`, async () => {
    await fixture(async ({ root, row }) => {
      const [value, owner] = change(row);
      assert.equal(
        await checkNativeAccountEvidenceFile(root, value, owner),
        expected,
      );
    });
  });

test("missing, modified and hardlinked files never verify; callback failure is not swallowed", async () => {
  await fixture(async ({ root, row, bytes, path }) => {
    await assert.rejects(
      checkNativeAccountEvidenceFile(root, row, account, () => {
        throw Error("sink failed");
      }),
      /sink failed/,
    );
    await writeFile(path, Buffer.alloc(bytes.length, 65));
    assert.equal(
      await checkNativeAccountEvidenceFile(root, row, account),
      "hash_mismatch",
    );
    await writeFile(path, bytes);
    const alias = join(root, "other-link");
    await link(path, alias);
    assert.equal(
      await checkNativeAccountEvidenceFile(root, row, account),
      "unsafe_path",
    );
    await rm(alias);
    await rm(path);
    assert.equal(
      await checkNativeAccountEvidenceFile(root, row, account),
      "missing",
    );
  });
});

test("legacy checker still requires exact original organization/workspace path", async () => {
  await fixture(async ({ root, row, bytes }) => {
    assert.equal(await checkEvidenceFile(root, row), "scope_path_mismatch");
    const relative_path = `organizations/${id(20)}/workspaces/${id(21)}/evidence/${asset}/original.html`;
    const path = join(root, relative_path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
    const legacy = {
      ...row,
      relative_path,
      organization_id: id(20),
      workspace_id: id(21),
    };
    assert.equal(await checkEvidenceFile(root, legacy), "verified");
    assert.equal(
      await checkEvidenceFile(root, { ...legacy, workspace_id: id(99) }),
      "scope_path_mismatch",
    );
    assert.equal(
      await checkNativeAccountEvidenceFile(root, legacy, account),
      "scope_path_mismatch",
    );
  });
});
