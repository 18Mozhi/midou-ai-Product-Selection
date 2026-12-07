import { createHash } from "node:crypto";
import { buildTaskProvenancePlan, retainedTaskLinks } from "./collection-task-provenance-plan.mjs";
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const reject = (condition) => {
  if (condition) throw Error("task_definition_projection_unsupported_or_drifted");
};
const nameOf = (line) => line.match(/^  (?:CONSTRAINT |(?:UNIQUE )?KEY )?`([^`]+)`/)?.[1];
// This fixed MySQL5.7 COPY/MODIFY vector re-emits affected single-column
// secondary indexes at the end of their UNIQUE/plain group. Preserve every
// clause byte; never sort/ignore indexes to make a raw definition match.
function reemitModifiedIndexes(state, column) {
  const moved = state.keys.filter(
    (line) => line.match(/^  (?:UNIQUE )?KEY `[^`]+` \(`([a-z_]+)`\)$/)?.[1] === column,
  );
  state.keys = state.keys.filter((line) => !moved.includes(line));
  for (const line of moved) {
    const nextPlain = line.startsWith("  UNIQUE KEY ")
      ? state.keys.findIndex((key) => key.startsWith("  KEY "))
      : -1;
    state.keys.splice(nextPlain < 0 ? state.keys.length : nextPlain, 0, line);
  }
}
const asciiType = (spec) => {
  const m =
    /^(CHAR\(36\)|VARCHAR\(128\)) CHARACTER SET ascii(?: COLLATE (ascii_general_ci|ascii_bin))? NULL$/.exec(
      spec,
    );
  if (m)
    return (
      m[1].toLowerCase() +
      " CHARACTER SET ascii" +
      (m[2] === "ascii_bin" ? " COLLATE ascii_bin" : "") +
      " DEFAULT NULL"
    );
  if (spec === "JSON NULL") return "json DEFAULT NULL";
  if (spec === "SMALLINT UNSIGNED NULL") return "smallint(5) unsigned DEFAULT NULL";
  throw Error("task_definition_projection_unsupported_or_drifted");
};
// Narrow offline projection of this compiler's fixed96 vector, never an arbitrary SQL interpreter.
// Unaffected clauses/table options are retained byte-for-byte. No DB/credentials/execution.
export function projectTaskCompleteDefinitions({
  before,
  expectedBeforeSha256,
  pristineSchema,
  expectedSchemaSha256,
} = {}) {
  reject(
    hash(before) !== expectedBeforeSha256 ||
      before?.format !== "mysql57-show-create-v1" ||
      before.database !== "product_scout" ||
      !Array.isArray(before.definitions),
  );
  const plan = buildTaskProvenancePlan(pristineSchema);
  reject(plan.schema_sha256 !== expectedSchemaSha256 || plan.forward_statements.length !== 96);
  const output = structuredClone(before),
    tables = new Map();
  reject(new Set(output.definitions.map((d) => d.table)).size !== output.definitions.length);
  const affected = [...new Set(retainedTaskLinks.map((x) => x[0]))];
  for (const table of affected) {
    const entry = output.definitions.find((d) => d.table === table);
    reject(!entry);
    const m = /^CREATE TABLE `([^`]+)` \(\n([\s\S]*)\n\) ([\s\S]+)$/.exec(entry.create_sql);
    reject(!m || m[1] !== table || !m[3].includes("DEFAULT CHARSET=utf8mb4"));
    const clauses = m[2].split(",\n");
    reject(
      clauses.some(
        (c) =>
          c.includes("\n") ||
          !/^  (?:`[a-z0-9_]+` |PRIMARY KEY |UNIQUE KEY |KEY |CONSTRAINT )/.test(c),
      ),
    );
    const columns = clauses.filter((c) => c.startsWith("  `")),
      keys = clauses.filter((c) => /^  (?:PRIMARY KEY|UNIQUE KEY|KEY) /.test(c)),
      fks = clauses.filter((c) => c.startsWith("  CONSTRAINT "));
    reject(JSON.stringify(fks.map(nameOf)) !== JSON.stringify(fks.map(nameOf).sort()));
    const state = { entry, columns, keys, fks, suffix: m[3] };
    tables.set(table, state);
    for (const [, column, parent, constraint] of retainedTaskLinks.filter((x) => x[0] === table)) {
      const c = pristineSchema.columns.find(
        (c) => c.table_name === table && c.column_name === column,
      );
      const f = pristineSchema.fks.find(
        (f) => f.table_name === table && f.constraint_name === constraint,
      );
      const originalType = asciiType(
        "CHAR(36) CHARACTER SET ascii COLLATE " + c.collation_name + " NULL",
      ).replace(/ DEFAULT NULL$/, c.is_nullable === "YES" ? " DEFAULT NULL" : " NOT NULL");
      reject(
        columns.find((line) => nameOf(line) === column) !== "  `" + column + "` " + originalType,
      );
      const expectedFk =
        "  CONSTRAINT `" +
        constraint +
        "` FOREIGN KEY (`" +
        column +
        "`) REFERENCES `" +
        parent +
        "` (`id`)" +
        (f.delete_rule === "RESTRICT" ? "" : " ON DELETE " + f.delete_rule);
      reject(fks.find((line) => nameOf(line) === constraint) !== expectedFk);
    }
  }
  const adopted = tables.get("automatic_source_schedules");
  reject(
    adopted.columns.find((c) => nameOf(c) === "historical_last_task_id") !==
      "  `historical_last_task_id` char(36) CHARACTER SET ascii DEFAULT NULL",
  );
  for (const sql of plan.forward_statements.slice(5)) {
    if (sql.startsWith("UPDATE ") || sql.startsWith("CREATE TRIGGER ")) continue;
    const m = /^ALTER TABLE `([^`]+)` ([\s\S]+);$/.exec(sql);
    reject(!m || !tables.has(m[1]));
    const state = tables.get(m[1]);
    for (const clause of m[2].split(
      /,\s*(?=(?:ADD COLUMN|MODIFY COLUMN|DROP FOREIGN KEY|ADD CONSTRAINT|ADD INDEX) )/,
    )) {
      let c = /^(ADD|MODIFY) COLUMN `?([a-z_]+)`? (.+)$/.exec(clause);
      if (c) {
        const line = "  `" + c[2] + "` " + asciiType(c[3]);
        const index = state.columns.findIndex((l) => nameOf(l) === c[2]);
        reject(c[1] === "ADD" ? index !== -1 : index === -1);
        if (c[1] === "ADD") state.columns.push(line);
        else {
          state.columns[index] = line;
          reemitModifiedIndexes(state, c[2]);
        }
        continue;
      }
      c = /^DROP FOREIGN KEY `([^`]+)`$/.exec(clause);
      if (c) {
        const i = state.fks.findIndex((l) => nameOf(l) === c[1]);
        reject(i === -1);
        state.fks.splice(i, 1);
        continue;
      }
      c =
        /^ADD CONSTRAINT `([^`]+)` FOREIGN KEY \(`([^`]+)`\) REFERENCES `([^`]+)` \(`id`\) ON DELETE SET NULL$/.exec(
          clause,
        );
      if (c) {
        reject(state.fks.some((l) => nameOf(l) === c[1]));
        state.fks.push("  " + clause.slice(4));
        continue;
      }
      c = /^ADD INDEX `([^`]+)` \((`[a-z_]+`(?:,`[a-z_]+`)*)\)$/.exec(clause);
      if (c) {
        reject(state.keys.some((l) => nameOf(l) === c[1]));
        state.keys.push("  KEY `" + c[1] + "` (" + c[2] + ")");
        continue;
      }
      reject(true);
    }
  }
  for (const [table, s] of tables) {
    s.fks.sort((a, b) => (nameOf(a) < nameOf(b) ? -1 : nameOf(a) > nameOf(b) ? 1 : 0));
    s.entry.create_sql =
      "CREATE TABLE `" +
      table +
      "` (\n" +
      [...s.columns, ...s.keys, ...s.fks].join(",\n") +
      "\n) " +
      s.suffix;
  }
  return {
    before: { snapshot: structuredClone(before), sha256: expectedBeforeSha256 },
    after: { snapshot: output, sha256: hash(output) },
    changed_tables: output.definitions
      .filter((d, i) => d.create_sql !== before.definitions[i].create_sql)
      .map((d) => d.table),
    can_resume: false,
    can_purge: false,
  };
}
