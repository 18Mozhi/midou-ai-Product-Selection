import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const ROOT = "/www/wwwroot/ai选品";
const error = () => {
  throw Error("task_cleanup_live_boundary_probe_invalid");
};
const canonical = (p) => {
  if (fs.lstatSync(p).isSymbolicLink() || fs.realpathSync(p) !== p) error();
  return p;
};
const digest = (b) => createHash("sha256").update(b).digest("hex");

// Actual Linux/proc and read-only SQL collector. No pause, lease, HTTP, browser,
// evidence write, process control, credential output, or module installation.
export async function readTaskCleanupNodeBoundary(db, options = {}) {
  return readBoundary(db, options, null);
}

// Explicit DBA collector only. The normal business collector never accepts an identity override.
export async function readTaskDbaNodeBoundary(
  db,
  {
    coordinatorPid = null,
    expectedDbaAccount,
    businessConnection,
    expectedBusinessConnectionId,
    expectedBusinessAccount,
  } = {},
) {
  if (
    !/^[a-zA-Z0-9_-]+@[a-zA-Z0-9_.:%-]+$/.test(expectedDbaAccount ?? "") ||
    /^(root|product_scout)@/i.test(expectedDbaAccount) ||
    !businessConnection ||
    businessConnection === db ||
    typeof businessConnection.query !== "function" ||
    !Number.isSafeInteger(expectedBusinessConnectionId) ||
    expectedBusinessConnectionId <= 0 ||
    !/^product_scout@[^@]+$/.test(expectedBusinessAccount ?? "")
  )
    error();
  return readBoundary(db, { coordinatorPid }, expectedDbaAccount, {
    businessConnection,
    expectedBusinessConnectionId,
    expectedBusinessAccount,
  });
}

async function readBoundary(db, { coordinatorPid = null } = {}, expectedDbaAccount, business) {
  canonical(ROOT);
  canonical(ROOT + "/python");
  canonical(ROOT + "/config");
  if (coordinatorPid !== null && coordinatorPid !== process.ppid) error();
  const all = new Map(),
    project = [],
    ignored = new Set([process.pid, ...(coordinatorPid ? [coordinatorPid] : [])]);
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const base = "/proc/" + name;
    try {
      const stat = fs.readFileSync(base + "/stat", "utf8");
      const fields = stat
        .slice(stat.lastIndexOf(")") + 1)
        .trim()
        .split(/\s+/);
      const pid = Number(name);
      all.set(pid, Number(fields[1]));
      if (ignored.has(pid)) continue;
      const args = fs
        .readFileSync(base + "/cmdline")
        .toString()
        .split("\0");
      const cwd = fs.realpathSync(base + "/cwd");
      if (cwd !== ROOT && !cwd.startsWith(ROOT + "/") && !args.some((x) => x.includes(ROOT + "/")))
        continue;
      const role = args.includes("scoutops_crawler")
        ? "python"
        : args.some((x) => x.endsWith("apps/worker/dist/index.js"))
          ? "worker"
          : args.some(
                (x) =>
                  x.endsWith("apps/backend/dist/server.js") ||
                  x.endsWith("apps/api/dist/server.js"),
              )
            ? "node"
            : "other";
      project.push({
        pid,
        role,
        start_ticks: Number(fields[19]),
        thread_count: fs.readdirSync(base + "/task").length,
      });
    } catch (cause) {
      if (!["ENOENT", "ESRCH"].includes(cause.code)) throw cause;
    }
  }
  const python = project.filter((x) => x.role === "python");
  if (python.length !== 1) error();
  const active = python[0];
  if (!Number.isSafeInteger(active.start_ticks) || active.start_ticks <= 0) error();
  let descendants = new Set([active.pid]);
  for (;;) {
    const next = new Set([
      ...descendants,
      ...[...all].filter(([, ppid]) => descendants.has(ppid)).map(([pid]) => pid),
    ]);
    if (next.size === descendants.size) break;
    descendants = next;
  }
  const candidates = [
    ROOT + "/python/scoutops_crawler",
    ROOT + "/python/apps/crawler/scoutops_crawler",
  ].filter((p) => fs.existsSync(p));
  if (candidates.length !== 1) error();
  const pkg = canonical(candidates[0]),
    hashes = {};
  for (const name of fs
    .readdirSync(pkg)
    .filter((n) => n.endsWith(".py"))
    .sort()) {
    const file = canonical(pkg + "/" + name);
    if (!fs.statSync(file).isFile()) error();
    hashes[name] = digest(fs.readFileSync(file).toString("utf8").replaceAll("\r\n", "\n"));
  }
  const safeNames = new Set(["CRAWLER_API_BASE_URL", "CRAWLER_COMPLETION_SPOOL_ROOT"]),
    config = {};
  const env = canonical(ROOT + "/config/product_scout.env");
  for (const raw of fs
    .readFileSync(env, "utf8")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const at = line.indexOf("="),
      key = line.slice(0, at).trim();
    let value = line.slice(at + 1).trim();
    if (value.length >= 2 && ["'", '"'].includes(value[0]) && value.at(-1) === value[0])
      value = value.slice(1, -1);
    if (safeNames.has(key)) config[key] = value;
  }
  for (const part of fs
    .readFileSync("/proc/" + active.pid + "/environ")
    .toString()
    .split("\0")) {
    const at = part.indexOf("=");
    if (at > 0 && safeNames.has(part.slice(0, at))) config[part.slice(0, at)] = part.slice(at + 1);
  }
  let loopback = false;
  try {
    const api = new URL((config.CRAWLER_API_BASE_URL || "http://127.0.0.1:4101").trim());
    loopback =
      api.protocol === "http:" &&
      api.hostname === "127.0.0.1" &&
      api.port === "4101" &&
      !api.username &&
      !api.password &&
      !api.search &&
      !api.hash &&
      ["", "/"].includes(api.pathname);
  } catch {}
  const cwd = fs.realpathSync("/proc/" + active.pid + "/cwd");
  const spool = path.resolve(
    cwd,
    config.CRAWLER_COMPLETION_SPOOL_ROOT || "./runtime/crawler-completions",
  );
  if (!spool.startsWith(ROOT + "/runtime/")) error();
  let pending = 0,
    quarantine = 0,
    temporary = 0;
  if (fs.existsSync(spool)) {
    canonical(spool);
    for (const item of fs.readdirSync(spool, { withFileTypes: true })) {
      if (item.isSymbolicLink()) error();
      if (item.name === "quarantine" && item.isDirectory()) {
        canonical(spool + "/quarantine");
        const entries = fs.readdirSync(spool + "/quarantine", { withFileTypes: true });
        if (entries.some((x) => !x.isFile() || x.isSymbolicLink())) error();
        quarantine = entries.length;
      } else if (item.isFile() && item.name.endsWith(".json")) pending++;
      else if (item.isFile() && item.name.endsWith(".tmp")) temporary++;
      else error();
    }
  }
  let pauseOwner = null;
  const marker = ROOT + "/runtime/verification/collection-claims.pause";
  if (fs.existsSync(marker)) {
    canonical(marker);
    if (!fs.statSync(marker).isFile() || fs.statSync(marker).size > 4096) error();
    pauseOwner = JSON.parse(fs.readFileSync(marker, "utf8")).maintenanceId;
  }
  const inodeOwners = new Map();
  for (const p of project) {
    if (!["node", "worker", "python"].includes(p.role)) continue;
    const base = "/proc/" + p.pid;
    for (const fd of fs.readdirSync(base + "/fd")) {
      try {
        const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(base + "/fd/" + fd));
        if (m) inodeOwners.set(m[1], p.role);
      } catch (cause) {
        if (!["ENOENT", "ESRCH"].includes(cause.code)) throw cause;
      }
    }
    const text = fs.readFileSync(base + "/stat", "utf8");
    if (
      Number(
        text
          .slice(text.lastIndexOf(")") + 1)
          .trim()
          .split(/\s+/)[19],
      ) !== p.start_ticks
    )
      error();
  }
  const tcp = fs
    .readFileSync("/proc/net/tcp", "utf8")
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/));
  const tcp6 = fs
    .readFileSync("/proc/net/tcp6", "utf8")
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/));
  const listener = [...tcp, ...tcp6].some(
    (row) => row[3] === "0A" && parseInt(row[1].split(":")[1], 16) === 4101,
  );
  const [[identity]] = await db.query(
    "SELECT DATABASE() db,VERSION() version,CURRENT_USER() authenticated_as,@@port port",
  );
  if (
    identity?.db !== "product_scout" ||
    !/^5\.7\./.test(identity.version ?? "") ||
    (expectedDbaAccount === null
      ? !/^product_scout@[^@]+$/.test(identity.authenticated_as ?? "")
      : identity.authenticated_as !== expectedDbaAccount)
  )
    error();
  const ports = new Map();
  for (const row of tcp) {
    const remote = row[2].split(":"),
      local = row[1].split(":");
    if (
      remote[0] === "0100007F" &&
      parseInt(remote[1], 16) === Number(identity.port) &&
      inodeOwners.has(row[9])
    )
      ports.set(parseInt(local[1], 16), inodeOwners.get(row[9]));
  }
  const [sessions] = await db.query(
    "SELECT HOST host FROM information_schema.PROCESSLIST WHERE DB=DATABASE() AND ID<>CONNECTION_ID()",
  );
  const connections = { node: 0, worker: 0, python: 0, unattributed: 0 };
  for (const row of sessions) {
    const m = /^(?:127\.0\.0\.1|localhost):(\d+)$/.exec(row.host);
    connections[(m && ports.get(Number(m[1]))) || "unattributed"]++;
  }
  // DBA has only SUPER/PROCESS/TRIGGER: do not grant SELECT or invent zero counts.
  // Intake remains on the exact original, independently pinned business connection.
  const intakeDb = business?.businessConnection ?? db;
  if (expectedDbaAccount !== null) {
    const [[original]] = await intakeDb.query(
      "SELECT DATABASE() db,CURRENT_USER() authenticated_as,CONNECTION_ID() cid",
    );
    if (
      original?.db !== "product_scout" ||
      original.authenticated_as !== business.expectedBusinessAccount ||
      Number(original.cid) !== business.expectedBusinessConnectionId
    )
      error();
  }
  const [[intake]] = await intakeDb.query(`SELECT
    (SELECT COUNT(*) FROM automatic_source_schedules WHERE is_enabled=1) schedules,
    (SELECT COUNT(*) FROM trend_monitoring_rules WHERE status='enabled') rules,
    (SELECT COUNT(*) FROM collection_tasks WHERE status IN ('queued','scheduled')) waiting,
    (SELECT COUNT(*) FROM collection_tasks WHERE status IN ('leased','running','parsing','validating','persisted')) in_flight,
    (SELECT COUNT(*) FROM browser_collection_jobs WHERE status='leased') browser_leased,
    (SELECT COUNT(*) FROM crawler_scheduler_leases WHERE expires_at>UTC_TIMESTAMP(3)) scheduler_leases,
    (SELECT COUNT(*) FROM crawler_profile_leases WHERE expires_at>UTC_TIMESTAMP(3)) profile_leases`);
  return {
    root: ROOT,
    observed_at: new Date().toISOString(),
    python_source_hashes: hashes,
    python_identity: { pid: active.pid, start_ticks: active.start_ticks },
    python_count: 1,
    python_thread_count: active.thread_count,
    python_descendants: descendants.size - 1,
    unclassified_project_processes: project.filter((x) => x.role === "other").length,
    python_api_loopback_4101: loopback,
    spool_pending_files: pending,
    spool_quarantine_files: quarantine,
    spool_temporary_files: temporary,
    pause_owner: pauseOwner,
    node_count: project.filter((x) => ["node", "worker"].includes(x.role)).length,
    worker_count: project.filter((x) => x.role === "worker").length,
    node_listener: listener,
    db_connections: connections,
    intake,
  };
}
