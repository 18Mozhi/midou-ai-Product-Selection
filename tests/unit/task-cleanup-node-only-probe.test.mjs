import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
const source = await readFile(
  process.env.SCOUTOPS_TASK_CLEANUP_PROBE_SOURCE || "scripts/task-cleanup-node-only-probe.mjs",
  "utf8",
);
const load = new Function(
  "fs",
  "path",
  "createHash",
  source
    .replace(/^import .*;\r?\n/gm, "")
    .replace(
      "export async function readTaskCleanupNodeBoundary",
      "async function readTaskCleanupNodeBoundary",
    )
    .replace(/^export /gm, "") +
    ";return {business:readTaskCleanupNodeBoundary,dba:readTaskDbaNodeBoundary};",
);
const root = "/www/wwwroot/ai选品",
  pkg = root + "/python/scoutops_crawler",
  spool = root + "/runtime/crawler-completions";
function fixture(fault = {}) {
  const reads = [],
    queries = [];
  let checks = 0;
  const procs = {
    10: { role: "python", parent: 1 },
    20: { role: "backend", parent: 1 },
    30: { role: "api", parent: 20 },
    40: { role: "worker", parent: 20 },
  };
  if (fault.child) procs[11] = { role: "other", parent: 10 };
  const exists = new Set([root, pkg, spool, spool + "/quarantine"]);
  const names = [
    "__init__.py",
    "__main__.py",
    "completion_receipts.py",
    "config.py",
    "execution_runner.py",
    "lease_client.py",
    "main_loop.py",
    "playwright_bridge.py",
    "public_http.py",
    "runtime_client.py",
    "runtime_transport.py",
  ];
  const line = (port, inode, state = "01", remote = "0100007F:0CEA") =>
    `0: 0100007F:${port.toString(16)} ${remote} ${state} 0 0 0 0 0 ${inode}`;
  const fs = {
    existsSync: (p) => exists.has(p),
    lstatSync: (p) => ({
      isSymbolicLink: () => Boolean(fault.symlink && p === pkg + "/main_loop.py"),
    }),
    statSync: (p) => ({ isFile: () => true, size: 0 }),
    realpathSync: (p) => (p.endsWith("/cwd") ? root + "/backend" : p),
    readdirSync(p, options) {
      reads.push(p);
      if (p === "/proc") return Object.keys(procs);
      if (p === pkg) return names;
      if (p.endsWith("/task")) return ["main"];
      const fd = /^\/proc\/(\d+)\/fd$/.exec(p);
      if (fd) return Number(fd[1]) === 10 ? [] : ["1"];
      if (p === spool)
        return fault.pending
          ? [
              {
                name: "pending.json",
                isSymbolicLink: () => false,
                isDirectory: () => false,
                isFile: () => true,
              },
            ]
          : [];
      if (p === spool + "/quarantine") return [];
      throw Error("unexpected virtual read " + p);
    },
    readlinkSync(p) {
      const pid = Number(p.split("/")[2]);
      return "socket:[" + pid + "]";
    },
    readFileSync(p, encoding) {
      reads.push(p);
      let value;
      const proc = /^\/proc\/(\d+)\/(stat|cmdline|environ)$/.exec(p);
      if (proc) {
        const pid = Number(proc[1]),
          item = procs[pid];
        if (proc[2] === "stat") {
          const fields = Array(20).fill("0");
          fields[0] = "S";
          fields[1] = String(item.parent);
          fields[19] = String(pid * 100 + (fault.pidDrift && pid === 10 && checks++ > 0 ? 1 : 0));
          value = `${pid} (owned) ` + fields.join(" ");
        }
        if (proc[2] === "cmdline")
          value =
            item.role === "python"
              ? "python\0-m\0scoutops_crawler\0"
              : item.role === "other"
                ? "node\0" + root + "/backend/scripts/run-playwright-crawler.mjs\0"
                : "node\0apps/" +
                  item.role +
                  "/dist/" +
                  (item.role === "worker" ? "index.js" : "server.js") +
                  "\0";
        if (proc[2] === "environ") value = "CREDENTIALS_MASTER_KEY=CANARY-DO-NOT-OUTPUT\0";
      } else if (p.startsWith(pkg + "/")) value = "owned synthetic module\r\n";
      else if (p === root + "/config/product_scout.env")
        value =
          "CRAWLER_API_BASE_URL=" +
          (fault.external ? "https://outside.invalid" : "http://127.0.0.1:4101") +
          "\nCRAWLER_COMPLETION_SPOOL_ROOT=" +
          spool +
          "\nCRAWLER_SERVICE_TOKEN=CANARY-DO-NOT-OUTPUT";
      else if (p === "/proc/net/tcp")
        value =
          "header\n" +
          [
            line(45020, 20),
            line(45030, 30),
            line(45040, 40),
            line(4101, 500, "0A", "00000000:0000"),
          ].join("\n");
      else if (p === "/proc/net/tcp6") value = "header\n";
      else throw Error("unexpected virtual file " + p);
      return encoding ? value : Buffer.from(value);
    },
  };
  const db = {
    async query(sql) {
      queries.push(sql);
      assert.ok(/^SELECT\b/.test(sql), "collector may not mutate");
      if (sql.startsWith("SELECT DATABASE()"))
        return [
          [
            {
              db: fault.db ? "other" : "product_scout",
              version: "5.7.44-log",
              authenticated_as: fault.account ?? "product_scout@localhost",
              port: 3306,
            },
          ],
        ];
      if (sql.includes("PROCESSLIST"))
        return [
          [
            { host: "127.0.0.1:45020" },
            { host: "localhost:45030" },
            { host: fault.foreign ? "127.0.0.1:49999" : "127.0.0.1:45040" },
          ],
        ];
      return [
        [
          {
            schedules: 0,
            rules: 0,
            waiting: 0,
            in_flight: 0,
            browser_leased: 0,
            scheduler_leases: 0,
            profile_leases: 0,
          },
        ],
      ];
    },
  };
  const readers = load(fs, path.posix, createHash);
  return { read: readers.business, readDba: readers.dba, db, reads, queries };
}

test("explicit DBA collector pins a non-root account without changing the business collector", async () => {
  const f = fixture({ account: "scoutops_dba_fixture@localhost" });
  await assert.rejects(f.read(f.db), /probe_invalid/);
  assert.equal(
    (await f.readDba(f.db, { expectedDbaAccount: "scoutops_dba_fixture@localhost" })).python_count,
    1,
  );
  await assert.rejects(f.readDba(f.db, { expectedDbaAccount: "root@localhost" }), /probe_invalid/);
  await assert.rejects(
    f.readDba(f.db, { expectedDbaAccount: "other_fixture@localhost" }),
    /probe_invalid/,
  );
});
test("actual collector logic reads proc/file/SQL facts without writing or exposing credential material", async () => {
  const f = fixture(),
    data = await f.read(f.db);
  assert.equal(data.node_count, 3);
  assert.equal(data.worker_count, 1);
  assert.equal(data.python_descendants, 0);
  assert.equal(data.python_thread_count, 1);
  assert.equal(data.node_listener, true);
  assert.equal(data.pause_owner, null);
  assert.equal(Object.keys(data.python_source_hashes).length, 11);
  assert.deepEqual(data.db_connections, { node: 2, worker: 1, python: 0, unattributed: 0 });
  assert.equal(data.python_api_loopback_4101, true);
  assert.equal(JSON.stringify(data).includes("CANARY"), false);
  assert.equal(f.queries.length, 3);
});
for (const [fault, field, value] of [
  ["child", "python_descendants", 1],
  ["pending", "spool_pending_files", 1],
  ["external", "python_api_loopback_4101", false],
])
  test(`collector preserves unsafe ${fault} fact for rejection rather than faking idle`, async () => {
    const f = fixture({ [fault]: true });
    assert.equal((await f.read(f.db))[field], value);
  });
test("collector does not hide a visible DB connection outside verified Node processes", async () => {
  const f = fixture({ foreign: true });
  assert.equal((await f.read(f.db)).db_connections.unattributed, 1);
});
for (const fault of ["symlink", "pidDrift", "db"])
  test(`collector rejects ${fault}`, async () => {
    const f = fixture({ [fault]: true });
    await assert.rejects(f.read(f.db));
  });
