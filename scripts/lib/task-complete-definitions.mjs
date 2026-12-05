import { createHash } from "node:crypto";
import { assertAccountProductionTarget } from "./account-production-fence.mjs";

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const reject = (condition) => {
  if (condition) throw Error("task_rebase_complete_definitions_unverified");
};
const inventorySql =
  "SELECT TABLE_NAME name,TABLE_TYPE type FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME";

// Raw SHOW CREATE is intentionally not whitespace-normalized or stripped of table options.
// Caller must independently approve both phase snapshots; this module cannot project DDL.
export async function captureTaskCompleteDefinitions(db, assertStable) {
  reject(typeof assertStable !== "function");
  const checkedQuery = async (sql) => {
    reject((await assertStable(db)) === false);
    const result = await db.query(sql);
    reject((await assertStable(db)) === false);
    return result;
  };
  await assertAccountProductionTarget({ query: checkedQuery });
  const identitySql =
    "SELECT CONNECTION_ID() connection_id,@@session.sql_quote_show_create quote_names";
  const [[first]] = await checkedQuery(identitySql);
  reject(
    !Number.isSafeInteger(Number(first?.connection_id)) ||
      Number(first.connection_id) <= 0 ||
      Number(first.quote_names) !== 1,
  );
  const read = async () => {
    const [tables] = await checkedQuery(inventorySql);
    reject(!Array.isArray(tables) || !tables.length || tables.length > 4096);
    const names = tables.map((row) => row.name);
    reject(new Set(names).size !== names.length);
    const definitions = [];
    for (const row of tables) {
      reject(
        row.type !== "BASE TABLE" ||
          typeof row.name !== "string" ||
          !/^[a-zA-Z0-9_]{1,64}$/.test(row.name),
      );
      const [rows] = await checkedQuery("SHOW CREATE TABLE `" + row.name + "`");
      const ddl = rows?.[0]?.["Create Table"];
      reject(
        rows?.length !== 1 ||
          rows[0].Table !== row.name ||
          typeof ddl !== "string" ||
          !ddl.startsWith("CREATE TABLE `" + row.name + "` (") ||
          Buffer.byteLength(ddl, "utf8") > 8 * 1024 * 1024,
      );
      definitions.push({ table: row.name, create_sql: ddl });
    }
    return { format: "mysql57-show-create-v1", database: "product_scout", definitions };
  };
  const before = await read();
  const after = await read();
  const [[last]] = await checkedQuery(identitySql);
  reject(
    String(last?.connection_id) !== String(first.connection_id) ||
      Number(last?.quote_names) !== 1 ||
      digest(before) !== digest(after),
  );
  return { snapshot: before, sha256: digest(before) };
}

export function createTaskCompleteDefinitionsVerifier({ before, after, assertStable } = {}) {
  reject(typeof assertStable !== "function");
  const expected = structuredClone({ before, after });
  for (const phase of ["before", "after"]) {
    const entry = expected[phase];
    reject(
      !entry ||
        !/^[a-f0-9]{64}$/.test(entry.sha256 ?? "") ||
        digest(entry.snapshot) !== entry.sha256,
    );
  }
  return async (db, { phase, expected_sha256, binding } = {}) => {
    reject(!["before", "after"].includes(phase));
    const entry = expected[phase];
    reject(
      expected_sha256 !== entry.sha256 || binding?.[phase + "_definitions_sha256"] !== entry.sha256,
    );
    const current = await captureTaskCompleteDefinitions(db, assertStable);
    reject(current.sha256 !== entry.sha256);
    return { status: "complete_definitions_verified", sha256: current.sha256 };
  };
}
