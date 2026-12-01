import { createHmac, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { AuditEvent } from "@scoutops/audit";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { ApiError } from "./api-foundation.js";
import { normalizeCookieBundle } from "./credential-asset-service.js";

export const source1688Nodes = [221, 222, 223, 224, 225, 226] as const;
const accountId = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const terminal = new Set(["idle", "success", "failed", "cancelled", "expired"]);
const states = new Set([...terminal, "queued", "logging_in", "verification_required", "syncing"]);
const fail = (status: number, code: string, hint: string): never => {
  throw new ApiError(status, code, "1688 操作未完成。", hint);
};
export interface Source1688Actor {
  actorId: string;
  sessionHash: string;
  requestId: string;
  traceId: string;
}
export async function withSource1688Lock<T>(
  pool: Pick<Pool, "getConnection">,
  run: () => Promise<T>,
): Promise<T> {
  const c = await pool.getConnection();
  let state = "unknown",
    destroyed = false;
  try {
    const [[lock]] = await c.query<RowDataPacket[]>({
      sql: "SELECT GET_LOCK('scoutops:source1688-operator:v1',0) acquired",
      timeout: 4000,
    });
    if (Number(lock?.acquired) === 0) {
      state = "not_held";
      return fail(
        409,
        "source1688_operator_busy",
        "已有 1688 操作正在处理。等待完成后核对回执，不要重复提交。",
      );
    }
    if (Number(lock?.acquired) !== 1)
      return fail(503, "source1688_operator_lock_unavailable", "无法确认操作锁，未开始节点写入。");
    state = "held";
    return await run();
  } finally {
    if (state === "held")
      try {
        const [[released]] = await c.query<RowDataPacket[]>({
          sql: "SELECT RELEASE_LOCK('scoutops:source1688-operator:v1') released",
          timeout: 4000,
        });
        if (Number(released?.released) !== 1) {
          destroyed = true;
          c.destroy();
        }
      } catch {
        destroyed = true;
        c.destroy();
      }
    if (state === "unknown") {
      destroyed = true;
      c.destroy();
    }
    if (!destroyed) c.release();
  }
}
export interface Source1688Options {
  token: string;
  root: string;
  secret: string;
  audit: (e: AuditEvent) => Promise<void>;
  exclusive: <T>(run: () => Promise<T>) => Promise<T>;
  fetcher?: typeof fetch;
}
interface Claim {
  id: string;
  actorId: string;
  sessionHash: string;
  accountId: string;
  runId: string | null;
  expiresAt: number;
}
interface Receipt {
  operation_id: string;
  status: string;
  action: string;
  nodes?: Array<{ node_id: number; status: string }>;
  claim_id?: string;
  audit_pending?: boolean;
  error_code?: string;
}
interface Operation {
  actorId: string;
  digest: string;
  action: string;
  intent: AuditEvent;
  completion?: AuditEvent;
  result?: Receipt;
}
export type Source1688Event = {
  type: string;
  x?: number;
  y?: number;
  key?: string;
  text?: string;
  delay?: number;
};
export function valid1688Events(value: unknown): value is Source1688Event[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 160) return false;
  return value.every((e) => {
    if (!e || typeof e !== "object" || Array.isArray(e)) return false;
    if (!["move", "down", "up", "key", "text"].includes(e.type)) return false;
    const fields =
      e.type === "key"
        ? ["type", "key", "delay"]
        : e.type === "text"
          ? ["type", "text", "delay"]
          : ["type", "x", "y", "delay"];
    if (Object.keys(e).some((k) => !fields.includes(k))) return false;
    if (e.delay !== undefined && (!Number.isFinite(e.delay) || e.delay < 0 || e.delay > 100))
      return false;
    if (e.type === "key")
      return ["Enter", "Tab", "Backspace", "Escape", "ArrowLeft", "ArrowRight"].includes(e.key);
    if (e.type === "text")
      return typeof e.text === "string" && e.text.length >= 1 && e.text.length <= 100;
    return (
      typeof e.x === "number" &&
      typeof e.y === "number" &&
      Number.isFinite(e.x) &&
      Number.isFinite(e.y) &&
      e.x >= 0 &&
      e.x < 1100 &&
      e.y >= 0 &&
      e.y < 760
    );
  });
}

/** Fixed shared-node contracts. No arbitrary URL, credential echo, solver, restart or task recovery. */
export class Source1688Operator {
  constructor(
    private readonly o: Source1688Options,
    private readonly now = () => Date.now(),
  ) {}
  private node(value: number) {
    if (!source1688Nodes.includes(value as 221))
      fail(400, "source1688_node_invalid", "从固定采集节点列表选择。 ");
    return value;
  }
  private configured() {
    if (!this.o.token || !this.o.secret)
      fail(
        503,
        "source1688_unconfigured",
        "联系管理员核对本项目现有 LAN_1688_TOKEN 配置；不要发送 Cookie。 ",
      );
  }
  private async remote(
    node: number,
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    this.configured();
    this.node(node);
    if (
      ![
        "/admin/alibaba1688-accounts",
        "/admin/alibaba1688-session",
        "/admin/alibaba1688-login/session",
        "/admin/alibaba1688-login/actions",
      ].includes(path)
    )
      throw Error("source1688_internal_path_invalid");
    try {
      const r = await (this.o.fetcher ?? fetch)(`http://192.168.1.${node}:8880${path}`, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(6000),
        headers: { Authorization: `Bearer ${this.o.token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const reader = r.body?.getReader();
      let size = 0;
      const chunks: Uint8Array[] = [];
      if (reader)
        try {
          while (true) {
            const c = await reader.read();
            if (c.done) break;
            size += c.value.byteLength;
            if (size > 2_800_000) {
              await reader.cancel();
              throw Error("oversize");
            }
            chunks.push(c.value);
          }
        } finally {
          reader.releaseLock();
        }
      const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!r.ok || !data || typeof data !== "object" || data.success !== true)
        fail(
          r.status === 409 ? 409 : 503,
          "source1688_node_rejected",
          "节点未确认本次操作。请刷新真实状态，不要自动重试或重启服务。 ",
        );
      return data;
    } catch (e) {
      if (e instanceof ApiError) throw e;
      return fail(
        503,
        "source1688_node_unavailable",
        method === "GET"
          ? "暂时无法读取节点，请稍后手动刷新。"
          : "请求回执未确认。请先核对真实节点状态，不要重复提交。 ",
      );
    }
  }
  async accounts(node: number) {
    const data = await this.remote(node, "/admin/alibaba1688-accounts");
    if (!Array.isArray(data.profiles) || data.profiles.length > 100)
      fail(503, "source1688_metadata_invalid", "节点账号资料格式不符，请联系管理员。 ");
    return {
      node_id: node,
      accounts: (data.profiles as Record<string, unknown>[]).map((p) => {
        if (!accountId.test(String(p.account_id)))
          fail(503, "source1688_metadata_invalid", "节点账号标识不符。 ");
        const mask =
          typeof p.username_masked === "string" && p.username_masked.includes("*")
            ? p.username_masked.slice(0, 100)
            : "已配置账号";
        const safe = (v: unknown) =>
          typeof v === "string" && /^[a-z_]{1,40}$/.test(v) ? v : "unknown";
        return {
          account_id: String(p.account_id),
          name: mask,
          enabled: p.enabled === true,
          configured: p.configured === true,
          active: p.active === true,
          cookie_status: safe(p.cookie_status),
          last_refresh_status: safe(p.last_refresh_status),
          last_refresh_at:
            typeof p.last_refresh_at === "string" && Number.isFinite(Date.parse(p.last_refresh_at))
              ? p.last_refresh_at
              : null,
        };
      }),
    };
  }
  private async account(node: number, id: string, login = false) {
    if (!accountId.test(id)) fail(400, "source1688_account_invalid", "选择实际节点上的账号。 ");
    const p = (await this.accounts(node)).accounts.find((p) => p.account_id === id && p.enabled);
    if (!p || (login && !p.configured))
      fail(
        409,
        "source1688_account_unavailable",
        "所选节点没有同一启用账号；人工登录还需要已有账号配置。不会改用其他账号。 ",
      );
  }
  private async json<T>(path: string): Promise<T | null> {
    try {
      const b = await readFile(path);
      if (b.length > 100_000) throw Error("oversize");
      return JSON.parse(b.toString("utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }
  private claimPath() {
    return join(this.o.root, "claim.json");
  }
  private async claim() {
    const c = await this.json<Claim>(this.claimPath());
    return c && c.expiresAt > this.now() ? c : null;
  }
  private async atomic(path: string, value: unknown) {
    const temp = path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
      await rename(temp, path);
    } finally {
      await unlink(temp).catch((e) => {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      });
    }
  }
  private async saveClaim(c: Claim) {
    await mkdir(this.o.root, { recursive: true, mode: 0o700 });
    await this.atomic(this.claimPath(), c);
  }
  private async own(a: Source1688Actor, id: string): Promise<Claim> {
    const c = await this.claim();
    if (!uuid.test(id) || !c || c.id !== id || !c.runId)
      return fail(410, "source1688_claim_expired", "本次人工验证已结束或回执未确认，请刷新核对。 ");
    if (c.actorId !== a.actorId || c.sessionHash !== a.sessionHash)
      return fail(
        403,
        "source1688_claim_not_owned",
        "仅本次接管的管理员登录会话可以查看画面或操作。 ",
      );
    return c;
  }
  private publicState(raw: Record<string, unknown>) {
    if (!states.has(String(raw.state)) || raw.width !== 1100 || raw.height !== 760)
      fail(503, "source1688_session_invalid", "验证节点状态不符合原合同，未开放画面操作。 ");
    return {
      state: String(raw.state),
      width: 1100,
      height: 760,
      cluster_sync:
        raw.state === "success"
          ? raw.cluster_sync &&
            typeof raw.cluster_sync === "object" &&
            (raw.cluster_sync as Record<string, unknown>).success === true
            ? "confirmed"
            : "not_confirmed"
          : "not_applicable",
    };
  }
  async verification(a: Source1688Actor, id?: string) {
    const c = id ? await this.own(a, id) : await this.claim();
    const raw = await this.remote(221, "/admin/alibaba1688-login/session");
    const state = this.publicState(raw);
    const mine =
      !!c &&
      c.actorId === a.actorId &&
      c.sessionHash === a.sessionHash &&
      c.runId === raw.session_id &&
      c.accountId === raw.account_id;
    if (id && !mine)
      fail(
        410,
        "source1688_session_changed",
        "节点验证会话已变化，保留最新状态，不操作其他会话。 ",
      );
    let image: string | null = null;
    if (id && mine && !terminal.has(state.state) && typeof raw.image === "string") {
      if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(raw.image))
        fail(503, "source1688_frame_invalid", "画面格式异常，请停止操作并联系管理员。 ");
      const b = Buffer.from(raw.image.split(",")[1]!, "base64");
      if (b.length > 2_000_000 || b.length < 3 || b[0] !== 255 || b[1] !== 216 || b[2] !== 255)
        fail(503, "source1688_frame_invalid", "验证画面不是有效 JPEG。 ");
      image = raw.image;
    }
    return { ...state, owned: mine, claim_id: mine ? c!.id : null, image };
  }
  private opPath(id: string) {
    return join(this.o.root, "operations", id + ".json");
  }
  private operationId(a: Source1688Actor, key: string) {
    const hash = createHmac("sha256", this.o.secret)
      .update(a.actorId + "\0" + key)
      .digest("hex");
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  }
  private async persist(id: string, v: Operation) {
    await mkdir(join(this.o.root, "operations"), { recursive: true, mode: 0o700 });
    await this.atomic(this.opPath(id), v);
  }
  async receipt(a: Source1688Actor, id: string) {
    if (!uuid.test(id)) return fail(400, "source1688_operation_invalid", "操作编号无效。 ");
    const p = await this.json<Operation>(this.opPath(id));
    if (!p || p.actorId !== a.actorId)
      return fail(404, "source1688_operation_not_found", "没有当前管理员的操作回执。 ");
    return p.result ?? { operation_id: id, status: "unknown", action: p.action };
  }
  async lookup(a: Source1688Actor, key: string) {
    this.configured();
    return this.receipt(a, this.operationId(a, key));
  }
  async finalize(a: Source1688Actor, id: string) {
    await this.receipt(a, id);
    return this.o.exclusive(async () => {
      const p = (await this.json<Operation>(this.opPath(id)))!;
      if (p.actorId !== a.actorId)
        return fail(403, "source1688_operation_not_owned", "只可核对自己的操作回执。 ");
      if (p.completion && p.result?.audit_pending) {
        await this.o.audit({ ...p.completion, occurred_at: new Date(p.completion.occurred_at) });
        p.result.audit_pending = false;
        await this.persist(id, p);
      }
      return p.result ?? { operation_id: id, status: "unknown", action: p.action };
    });
  }
  private async operation(
    a: Source1688Actor,
    key: string,
    action: string,
    input: unknown,
    meta: Record<string, unknown>,
    run: (id: string) => Promise<Receipt>,
  ) {
    this.configured();
    const id = this.operationId(a, key);
    const digest = createHmac("sha256", this.o.secret)
      .update(JSON.stringify([action, input]))
      .digest("hex");
    return this.o.exclusive(async () => {
      const prior = await this.json<Operation>(this.opPath(id));
      if (prior) {
        if (prior.actorId !== a.actorId || prior.digest !== digest || prior.action !== action)
          fail(
            409,
            "source1688_idempotency_conflict",
            "同一操作键的内容已变化，请核对原回执，不覆盖原操作。 ",
          );
        if (prior.completion && prior.result?.audit_pending) {
          await this.o.audit({
            ...prior.completion,
            occurred_at: new Date(prior.completion.occurred_at),
          });
          prior.result.audit_pending = false;
          await this.persist(id, prior);
        }
        return prior.result ?? { operation_id: id, status: "unknown", action };
      }
      const intent: AuditEvent = {
        id: randomUUID(),
        organization_id: null,
        workspace_id: null,
        actor_id: a.actorId,
        action: `platform.source1688.${action}.requested`,
        resource_type: "source1688_operation",
        resource_id: id,
        outcome: "succeeded",
        request_id: a.requestId,
        trace_id: a.traceId,
        metadata: meta,
        occurred_at: new Date(this.now()),
        schema_version: 1,
      };
      const record: Operation = { actorId: a.actorId, digest, action, intent };
      await this.persist(id, record);
      try {
        await this.o.audit(intent);
      } catch {
        record.result = {
          operation_id: id,
          status: "rejected",
          action,
          error_code: "source1688_audit_unavailable",
        };
        await this.persist(id, record);
        return record.result;
      }
      let result: Receipt;
      try {
        result = await run(id);
      } catch (e) {
        const code = e instanceof ApiError ? e.code : "source1688_operation_unconfirmed";
        result = {
          operation_id: id,
          status: [
            "source1688_account_unavailable",
            "source1688_verification_busy",
            "source1688_claim_busy",
            "source1688_claim_not_owned",
            "source1688_claim_expired",
            "source1688_session_changed",
          ].includes(code)
            ? "rejected"
            : "unknown",
          action,
          error_code: code,
        };
      }
      record.result = { ...result, audit_pending: true };
      record.completion = {
        ...intent,
        id: randomUUID(),
        action: `platform.source1688.${action}.completed`,
        outcome: result.status === "confirmed" ? "succeeded" : "blocked",
        metadata: {
          ...meta,
          status: result.status,
          ...(result.nodes ? { nodes: result.nodes } : {}),
        },
      };
      await this.persist(id, record);
      try {
        await this.o.audit(record.completion);
        record.result.audit_pending = false;
        await this.persist(id, record);
      } catch {
        /* intent and unknown/pending receipt retained; never repeat a remote write */
      }
      return record.result;
    });
  }
  async cookies(
    a: Source1688Actor,
    key: string,
    input: { account_id: string; node_ids: number[]; cookie_bundle: string },
  ) {
    if (
      !accountId.test(input.account_id) ||
      !Array.isArray(input.node_ids) ||
      !input.node_ids.length ||
      input.node_ids.length > 6 ||
      new Set(input.node_ids).size !== input.node_ids.length
    )
      fail(400, "source1688_input_invalid", "选择固定节点和同一账号。 ");
    input.node_ids.forEach((n) => this.node(n));
    const normalized = normalizeCookieBundle(input.cookie_bundle);
    const cookies = JSON.parse(normalized.value).cookies as Record<string, unknown>[];
    if (
      !cookies.every((c) => {
        const d = String(c.domain).replace(/^\./, "").toLowerCase();
        return (
          (d === "1688.com" || d.endsWith(".1688.com")) &&
          !/[\r\n;]/.test(String(c.name) + String(c.value))
        );
      })
    )
      fail(
        400,
        "source1688_cookie_scope_invalid",
        "只能导入属于 1688 的有效 Cookie，不会自动丢弃其他域后继续。 ",
      );
    return this.operation(
      a,
      key,
      "cookie",
      { ...input, cookie_bundle: normalized.value },
      { node_ids: input.node_ids, account_id: input.account_id, cookie_count: cookies.length },
      async (id) => {
        const live = await this.remote(221, "/admin/alibaba1688-login/session");
        if (!terminal.has(String(live.state)))
          fail(
            409,
            "source1688_verification_busy",
            "人工验证尚未结束，请先完成或取消再更新 Cookie。 ",
          );
        await Promise.all(input.node_ids.map((n) => this.account(n, input.account_id)));
        const nodes = [];
        for (const n of input.node_ids) {
          try {
            await this.remote(n, "/admin/alibaba1688-session", "PUT", {
              session: { cookies, account_id: input.account_id },
            });
            nodes.push({ node_id: n, status: "confirmed" });
          } catch {
            nodes.push({ node_id: n, status: "unknown" });
          }
        }
        return {
          operation_id: id,
          status: nodes.every((n) => n.status === "confirmed") ? "confirmed" : "not_confirmed",
          action: "cookie",
          nodes,
        };
      },
    );
  }
  async start(a: Source1688Actor, key: string, account: string) {
    if (!accountId.test(account))
      fail(400, "source1688_account_invalid", "先选择已配置的 1688 账号。 ");
    return this.operation(
      a,
      key,
      "verification_start",
      { account },
      { account_id: account, node_id: 221 },
      async (id) => {
        await this.account(221, account, true);
        // The original login service synchronizes its shared nodes after success.
        // Refuse if any of this project's six nodes does not own the same account.
        await Promise.all(source1688Nodes.map((node) => this.account(node, account)));
        const raw = await this.remote(221, "/admin/alibaba1688-login/session");
        if (!terminal.has(String(raw.state)))
          fail(
            409,
            "source1688_verification_busy",
            "节点已有进行中的人工验证，不接管或覆盖其他会话。 ",
          );
        const current = await this.claim();
        if (current && current.actorId !== a.actorId && !terminal.has(String(raw.state)))
          fail(409, "source1688_claim_busy", "已有管理员操作。 ");
        const c: Claim = {
          id,
          actorId: a.actorId,
          sessionHash: a.sessionHash,
          accountId: account,
          runId: null,
          expiresAt: this.now() + 600000,
        };
        await this.saveClaim(c);
        const opened = await this.remote(221, "/admin/alibaba1688-login/session", "POST", {
          account_id: account,
          manual: true,
        });
        if (opened.account_id !== account || !/^[a-f0-9]{32}$/.test(String(opened.session_id)))
          fail(503, "source1688_session_invalid", "人工会话回执不符，请先核对，勿重复启动。 ");
        c.runId = String(opened.session_id);
        await this.saveClaim(c);
        return {
          operation_id: id,
          status: "confirmed",
          action: "verification_start",
          claim_id: id,
        };
      },
    );
  }
  async command(a: Source1688Actor, key: string, id: string, events: unknown, cancel = false) {
    if (!uuid.test(id) || (!cancel && !valid1688Events(events)))
      fail(400, "source1688_events_invalid", "只支持本页面的有界人工鼠标、文字和按键操作。 ");
    return this.operation(
      a,
      key,
      cancel ? "verification_cancel" : "verification_input",
      { id, ...(cancel ? {} : { events }) },
      {
        claim_id: id,
        ...(cancel
          ? {}
          : {
              event_count: (events as Source1688Event[]).length,
              event_types: [...new Set((events as Source1688Event[]).map((e) => e.type))],
            }),
      },
      async (op) => {
        const c = await this.own(a, id);
        const current = await this.verification(a, id);
        if (terminal.has(current.state))
          return fail(410, "source1688_claim_expired", "原节点验证会话已结束，不再发送人工操作。");
        await this.remote(
          221,
          cancel ? "/admin/alibaba1688-login/session" : "/admin/alibaba1688-login/actions",
          cancel ? "DELETE" : "POST",
          { account_id: c.accountId, session_id: c.runId, ...(cancel ? {} : { events }) },
        );
        if (cancel) await this.saveClaim({ ...c, expiresAt: 0 });
        return {
          operation_id: op,
          status: "confirmed",
          action: cancel ? "verification_cancel" : "verification_input",
        };
      },
    );
  }
}
