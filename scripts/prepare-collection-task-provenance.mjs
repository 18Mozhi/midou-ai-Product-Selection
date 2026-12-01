import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { buildTaskProvenancePlan } from "./lib/collection-task-provenance-plan.mjs";

// Explicit offline input/output only. Never reads credentials or connects to MySQL.
if (process.argv.length !== 4)
  throw Error("usage: node prepare-collection-task-provenance.mjs SCHEMA_JSON NEW_PLAN_JSON");
const input = resolve(process.argv[2]),
  output = resolve(process.argv[3]);
if (input === output) throw Error("task_lineage_input_output_must_differ");
const plan = buildTaskProvenancePlan(JSON.parse(await readFile(input, "utf8")));
const bytes = Buffer.from(JSON.stringify(plan, null, 2) + "\n");
await writeFile(output, bytes, { flag: "wx", mode: 0o600 });
const reopened = await readFile(output);
if (!reopened.equals(bytes)) throw Error("task_lineage_output_readback_mismatch");
console.log(
  JSON.stringify({
    path: output,
    sha256: createHash("sha256").update(reopened).digest("hex"),
    bytes: reopened.length,
    links: plan.links.length,
    production_executable: false,
  }),
);
