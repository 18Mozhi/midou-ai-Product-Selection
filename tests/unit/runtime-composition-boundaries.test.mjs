import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { startWorkerLifecycle } from "../../apps/worker/dist/worker-runtime-lifecycle.js";

const parent = "3571a0a7b17042c4c7b9cec8deb119c526058d6e";
const parse = (source) => ts.createSourceFile("runtime.ts", source, ts.ScriptTarget.Latest, true);
const printer = ts.createPrinter({ removeComments: true });
const print = (node, source) => printer.printNode(ts.EmitHint.Unspecified, node, source);

test("operations and provider factories preserve original constructor order and arguments", async () => {
  for (const [oldFile, newFile, start, end] of [
    [
      "apps/api/src/server.ts",
      "apps/api/src/bootstrap/create-operations-runtime.ts",
      "const runtimeTopologyRepository =",
      "const { localAuth,",
    ],
    [
      "apps/worker/src/index.ts",
      "apps/worker/src/worker-provider-runtime.ts",
      "const providerFetch =",
      "const collectionRepository =",
    ],
  ]) {
    const before = execFileSync("git", ["show", `${parent}:${oldFile}`], { encoding: "utf8" });
    const original = parse(before.slice(before.indexOf(start), before.indexOf(end)));
    const current = parse(await readFile(newFile, "utf8"));
    const factory = current.statements.find(ts.isFunctionDeclaration);
    assert.ok(factory?.body);
    assert.deepEqual(
      factory.body.statements.slice(0, -1).map((node) => print(node, current)),
      original.statements.map((node) => print(node, original)),
      newFile,
    );
    assert.ok(ts.isReturnStatement(factory.body.statements.at(-1)));
  }
});

test("heartbeat keeps its interval and shutdown drains before persistence, Redis and database close", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const events = [],
    logs = [];
  t.mock.method(console, "log", (value) => logs.push(JSON.parse(value)));
  let stopping = false;
  const snapshot = { queues: [{ name: "example" }] };
  const stop = startWorkerLifecycle(
    {
      identity: { workerId: "local-worker" },
      runtime: { workerHeartbeatMs: 1234 },
      configFingerprint: "fixture",
    },
    { end: async () => events.push("database") },
    { close: async () => events.push("redis") },
    {
      get isStopping() {
        return stopping;
      },
      requestStop() {
        stopping = true;
        events.push("stop");
      },
      waitForIdle: async () => events.push("idle"),
    },
    { describe: () => [{ key: "example-source" }] },
    () => ({ snapshot: () => snapshot, stop: async () => events.push("scheduler") }),
    {
      writeBestEffort: async (value) => {
        assert.equal(value, snapshot);
        events.push("persist");
      },
    },
  );
  t.after(() => stop("TEST_CLEANUP"));
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0].registered_queues, ["example"]);
  assert.equal(logs[0].worker_id, "local-worker");
  assert.deepEqual(logs[0].registered_sources, ["example-source"]);
  t.mock.timers.tick(1233);
  assert.equal(logs.length, 1);
  t.mock.timers.tick(1);
  assert.equal(logs.length, 2);
  events.length = 0;
  await stop("SIGTERM");
  assert.deepEqual(events, ["stop", "scheduler", "idle", "persist", "redis", "database"]);
  assert.equal(logs.at(-1).status, "stopped");
  assert.equal(logs.at(-1).signal, "SIGTERM");
  await stop("SIGINT");
  t.mock.timers.tick(1234);
  assert.equal(logs.length, 3);
  assert.equal(events.length, 6);
});
