import mysql from "mysql2/promise";
import { createHash } from "node:crypto";
import { applyMigration } from "@scoutops/database";
const [action, encoded] = process.argv.slice(2);
const plan = JSON.parse(Buffer.from(encoded || "e30=", "base64").toString("utf8"));
const hash = (v) => createHash("sha256").update(v).digest("hex");
const name = "0198_automatic_intake_source_scope.up.sql";
const expectedSqlHash = "fe53c62710dbf502d16702a5ef49eed7522f56bd0d89e3a699e3d224dfe46f9b";
const env = process.env;
if (
  !["probe", "migrate", "verify"].includes(action) ||
  env.DB_HOST !== "127.0.0.1" ||
  env.DB_NAME !== "product_scout" ||
  env.DB_USER !== "product_scout"
)
  throw Error("intake_migration_identity_invalid");
const c = await mysql.createConnection({
  host: env.DB_HOST,
  port: Number(env.DB_PORT || 3306),
  user: env.DB_USER,
  password: env.DB_PASSWORD,
  database: env.DB_NAME,
  charset: "utf8mb4",
  connectTimeout: 4000,
});
let locked = false;
async function observe() {
  const [[identity]] = await c.query("SELECT VERSION() version,DATABASE() db,CURRENT_USER() user");
  if (
    !identity.version.startsWith("5.7.") ||
    identity.db !== "product_scout" ||
    !identity.user.startsWith("product_scout@")
  )
    throw Error("intake_migration_database_invalid");
  const [columns] = await c.query("SHOW FULL COLUMNS FROM automatic_source_schedules");
  const [[definition]] = await c.query("SHOW CREATE TABLE automatic_source_schedules");
  const ddl = definition["Create Table"];
  const [rows] = await c.query("SELECT * FROM automatic_source_schedules ORDER BY id");
  const old = rows.map(({ intake_scope, ...row }) => row);
  const [[tasks]] = await c.query(
    "SELECT COUNT(*) n FROM collection_tasks WHERE status IN ('scheduled','queued','leased','running','parsing','validating','persisted','retry_scheduled','rate_limited')",
  );
  const [ledger] = await c.query(
    "SELECT name,checksum FROM schema_migrations WHERE name IN (?,?) ORDER BY name",
    ["0197_retire_tenancy_roots.up.sql", name],
  );
  return {
    identity,
    columns,
    create_sha256: hash(ddl),
    create_without_scope_sha256: hash(
      ddl
        .split("\n")
        .filter((s) => !s.trimStart().startsWith("`intake_scope`"))
        .join("\n"),
    ),
    rows_sha256: hash(JSON.stringify(old)),
    row_count: rows.length,
    enabled_count: rows.filter((r) => r.is_enabled).length,
    scopes: [...new Set(rows.map((r) => r.intake_scope ?? null))],
    active_tasks: Number(tasks.n),
    ledger,
  };
}
function verifyOriginal(s) {
  const b = plan.before;
  if (
    !b ||
    s.rows_sha256 !== b.rows_sha256 ||
    s.row_count !== b.row_count ||
    s.enabled_count !== 0 ||
    s.active_tasks !== 0 ||
    JSON.stringify(s.columns.filter((r) => r.Field !== "intake_scope")) !==
      JSON.stringify(b.columns) ||
    s.create_without_scope_sha256 !== b.create_sha256
  )
    throw Error("intake_migration_preservation_failed");
  if (
    !s.ledger.some(
      (r) =>
        r.name === "0197_retire_tenancy_roots.up.sql" &&
        r.checksum === "03da4bc64a412092af9fdf0326f51bb7618e83c29937a4409866ee6aaca057cf",
    )
  )
    throw Error("intake_migration_baseline_ledger_invalid");
}
function verifyApplied(s) {
  verifyOriginal(s);
  const col = s.columns.find((r) => r.Field === "intake_scope");
  if (
    !col ||
    col.Type !== "enum('all','amazon_product')" ||
    col.Null !== "NO" ||
    col.Default !== "all" ||
    col.Collation !== "utf8mb4_unicode_ci" ||
    s.columns.length !== plan.before.columns.length + 1 ||
    s.scopes.some((v) => v !== "all") ||
    !s.ledger.some((r) => r.name === name && r.checksum === plan.sql_sha256)
  )
    throw Error("intake_migration_readback_failed");
}
try {
  await c.query("SET SESSION lock_wait_timeout=10");
  if (action !== "probe") {
    const [[lock]] = await c.query("SELECT GET_LOCK('scoutops:intake-scope0198',0) acquired");
    if (Number(lock.acquired) !== 1) throw Error("intake_migration_lock_busy");
    locked = true;
  }
  const before = await observe();
  if (action === "probe") console.log(JSON.stringify(before));
  else if (action === "verify") {
    verifyApplied(before);
    console.log(JSON.stringify(before));
  } else {
    if (
      plan.sql_sha256 !== expectedSqlHash ||
      plan.sql_sha256 !== hash(plan.sql.replace(/\r\n/g, "\n")) ||
      !/^--[\s\S]*ALTER TABLE automatic_source_schedules\s+ADD COLUMN intake_scope ENUM\('all','amazon_product'\) NOT NULL DEFAULT 'all';\s*$/.test(
        plan.sql,
      ) ||
      before.columns.some((r) => r.Field === "intake_scope") ||
      before.ledger.some((r) => r.name === name)
    )
      throw Error("intake_migration_not_pristine_no_retry");
    verifyOriginal(before);
    await applyMigration(
      {
        queryApplied: async () =>
          (await c.query("SELECT name,checksum FROM schema_migrations ORDER BY name"))[0],
        execute: (sql, values = []) => c.query(sql, values),
      },
      { name, sql: plan.sql },
    );
    const after = await observe();
    verifyApplied(after);
    console.log(JSON.stringify(after));
  }
} catch (e) {
  console.error(
    JSON.stringify({
      error: /^[a-z_]+$/.test(e.message) ? e.message : e.code || "intake_migration_failed",
      action,
    }),
  );
  process.exitCode = 1;
} finally {
  if (locked) await c.query("SELECT RELEASE_LOCK('scoutops:intake-scope0198')");
  await c.end();
}
