import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import ts from "typescript";
const input = JSON.parse(readFileSync(0, "utf8"));
if (!input || Object.keys(input).join() !== "original")
  throw Error("admin_ai_admission_input_invalid");
const bytes = Buffer.from(input.original, "base64"),
  original = bytes.toString("utf8");
if (bytes.length > 131072 || !Buffer.from(original).equals(bytes))
  throw Error("admin_ai_admission_source_invalid");
function target(text) {
  const tree = ts.createSourceFile(
    "state-machine.js",
    text,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.JS,
  );
  const matches = tree.statements.filter(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === "productionModelAdmission",
  );
  if (tree.parseDiagnostics.length || matches.length !== 1)
    throw Error("admin_ai_admission_function_invalid");
  return { start: matches[0].getStart(tree), end: matches[0].end, text: matches[0].getText(tree) };
}
const before = target(original),
  generated = readFileSync("apps/worker/dist/collection-task-state-machine.js", "utf8"),
  after = target(generated);
if (
  !before.text.includes("loadRuntimeConfig().ai.baseUrl") ||
  original.includes("configuredAiStore") ||
  original.includes("resolveAiEndpoint") ||
  !after.text.includes("configuredAiStore") ||
  !after.text.includes("resolveAiEndpoint")
)
  throw Error("admin_ai_admission_recipe_drift");
const imports =
  'import { configuredAiStore } from "./configured-ai-provider.js";\nimport { resolveAiEndpoint } from "@scoutops/credentials";\n';
const result = imports + original.slice(0, before.start) + after.text + original.slice(before.end);
target(result);
const outside = original.slice(0, before.start) + original.slice(before.end);
console.log(
  JSON.stringify({
    content: Buffer.from(result).toString("base64"),
    proof: {
      before_function: before.text,
      after_function: after.text,
      outside_sha256: createHash("sha256").update(outside).digest("hex"),
    },
  }),
);
