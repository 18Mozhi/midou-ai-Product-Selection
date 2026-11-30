import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { LocalAuthService } from "@scoutops/auth";
import type { AuthorizationService } from "@scoutops/authorization";
import type { Source1688Operator, Source1688Actor } from "./source-1688-operator.js";
import { ApiError, requireIdempotencyKey } from "./api-foundation.js";
import { sessionToken } from "./auth-routes.js";
import { requireCrawlerWritesEnabled } from "./account-read-rehearsal.js";
export interface Source1688RouteOptions {
  service: Source1688Operator;
  auth: LocalAuthService;
  authorization: AuthorizationService;
  webOrigin: string;
  secureCookie: boolean;
  accountReadRehearsal?: boolean;
}
export function registerSource1688Routes(app: FastifyInstance, o: Source1688RouteOptions) {
  const base = "/api/v1/platform/source-1688";
  const actor = async (r: FastifyRequest, write = false): Promise<Source1688Actor> => {
    if (write && r.headers.origin !== o.webOrigin)
      throw new ApiError(403, "origin_forbidden", "请求来源不允许。", "从本平台管理员页面操作。");
    const a = await o.auth.authenticate(sessionToken(r, o.secureCookie)),
      requestId = String(r.headers["x-request-id"]),
      traceId = String(r.headers["x-trace-id"]);
    await o.authorization.authorize({
      actorId: a.user.id,
      capability: "platform:superadmin",
      surface: "api",
      requestId,
      traceId,
    });
    if (write) requireCrawlerWritesEnabled(o.accountReadRehearsal);
    return {
      actorId: a.user.id,
      sessionHash: createHash("sha256").update(a.session.id).digest("hex"),
      requestId,
      traceId,
    };
  };
  const envelope = (data: unknown, r: FastifyRequest) => ({
    data,
    request_id: String(r.headers["x-request-id"]),
    trace_id: String(r.headers["x-trace-id"]),
  });
  const body = (r: FastifyRequest, keys: string[]) => {
    const b = r.body;
    if (
      !b ||
      typeof b !== "object" ||
      Array.isArray(b) ||
      Object.keys(b).some((k) => !keys.includes(k))
    )
      throw new ApiError(
        400,
        "source1688_input_invalid",
        "操作内容无效。",
        "使用本页面提供的操作。",
      );
    return b as Record<string, unknown>;
  };
  app.get(base + "/nodes/:nodeId/accounts", async (r, reply) => {
    await actor(r);
    const id = String((r.params as { nodeId: string }).nodeId);
    if (!/^22[1-6]$/.test(id))
      throw new ApiError(400, "source1688_node_invalid", "节点无效。", "选择固定采集节点。");
    reply.header("cache-control", "private, no-store");
    return envelope(await o.service.accounts(Number(id)), r);
  });
  app.get(base + "/verification", async (r, reply) => {
    const a = await actor(r);
    reply.header("cache-control", "private, no-store");
    return envelope(await o.service.verification(a), r);
  });
  app.get(base + "/verification/:claimId", async (r, reply) => {
    const a = await actor(r);
    reply.header("cache-control", "private, no-store").header("x-content-type-options", "nosniff");
    return envelope(await o.service.verification(a, (r.params as { claimId: string }).claimId), r);
  });
  app.get(base + "/operations/:operationId", async (r, reply) => {
    const a = await actor(r);
    reply.header("cache-control", "private, no-store");
    return envelope(
      await o.service.receipt(a, (r.params as { operationId: string }).operationId),
      r,
    );
  });
  app.get(base + "/operations", async (r, reply) => {
    const a = await actor(r),
      key = requireIdempotencyKey(r);
    reply.header("cache-control", "private, no-store");
    return envelope(await o.service.lookup(a, key), r);
  });
  app.post(base + "/operations/:operationId/finalize", async (r, reply) => {
    const a = await actor(r, true);
    requireIdempotencyKey(r);
    body(r, []);
    reply.header("cache-control", "private, no-store");
    return envelope(
      await o.service.finalize(a, (r.params as { operationId: string }).operationId),
      r,
    );
  });
  app.post(base + "/cookies", { bodyLimit: 2_100_000 }, async (r, reply) => {
    const a = await actor(r, true),
      key = requireIdempotencyKey(r),
      b = body(r, ["account_id", "node_ids", "cookie_bundle"]);
    if (
      typeof b.account_id !== "string" ||
      typeof b.cookie_bundle !== "string" ||
      !Array.isArray(b.node_ids) ||
      !b.node_ids.every((n) => Number.isInteger(n))
    )
      throw new ApiError(
        400,
        "source1688_input_invalid",
        "Cookie 导入内容无效。",
        "选择账号、更新范围和本人有权使用的 Cookie 文件。",
      );
    reply.header("cache-control", "private, no-store");
    return envelope(
      await o.service.cookies(
        a,
        key,
        b as { account_id: string; node_ids: number[]; cookie_bundle: string },
      ),
      r,
    );
  });
  app.post(base + "/verification", async (r, reply) => {
    const a = await actor(r, true),
      key = requireIdempotencyKey(r),
      b = body(r, ["account_id"]);
    if (typeof b.account_id !== "string")
      throw new ApiError(400, "source1688_account_invalid", "请选择账号。", "选择现有节点账号。");
    reply.header("cache-control", "private, no-store");
    return envelope(await o.service.start(a, key, b.account_id), r);
  });
  app.post(base + "/verification/:claimId/events", { bodyLimit: 64000 }, async (r, reply) => {
    const a = await actor(r, true),
      key = requireIdempotencyKey(r),
      b = body(r, ["events"]);
    reply.header("cache-control", "private, no-store");
    return envelope(
      await o.service.command(a, key, (r.params as { claimId: string }).claimId, b.events),
      r,
    );
  });
  app.post(base + "/verification/:claimId/cancel", async (r, reply) => {
    const a = await actor(r, true),
      key = requireIdempotencyKey(r);
    body(r, []);
    reply.header("cache-control", "private, no-store");
    return envelope(
      await o.service.command(a, key, (r.params as { claimId: string }).claimId, null, true),
      r,
    );
  });
}
