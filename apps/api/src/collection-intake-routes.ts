import type { FastifyInstance, FastifyRequest } from "fastify";
import type { LocalAuthService } from "@scoutops/auth";
import type { AuthorizationService } from "@scoutops/authorization";
import type { CollectionIntakeService } from "./collection-intake-service.js";
import { sessionToken } from "./auth-routes.js";
import { ApiError, requireIdempotencyKey } from "./api-foundation.js";
import { requireCrawlerWritesEnabled } from "./account-read-rehearsal.js";

export interface CollectionIntakeRouteOptions {
  service: Pick<CollectionIntakeService, "read" | "update">;
  authorization: AuthorizationService;
  auth: LocalAuthService;
  secureCookie: boolean;
  webOrigin: string;
  accountReadRehearsal?: boolean;
}
export function registerCollectionIntakeRoutes(
  app: FastifyInstance,
  o: CollectionIntakeRouteOptions,
) {
  const ids = (r: FastifyRequest) => ({
    requestId: String(r.headers["x-request-id"]),
    traceId: String(r.headers["x-trace-id"]),
  });
  const actor = async (r: FastifyRequest) => {
    const a = await o.auth.authenticate(sessionToken(r, o.secureCookie));
    await o.authorization.authorize({
      actorId: a.user.id,
      capability: "platform:superadmin",
      surface: "api",
      ...ids(r),
    });
    return a.user.id;
  };
  const envelope = (data: unknown, r: FastifyRequest) => ({
    data,
    request_id: ids(r).requestId,
    trace_id: ids(r).traceId,
  });
  app.get("/api/v1/platform/collection-intake", async (r, reply) => {
    await actor(r);
    reply.header("cache-control", "private, no-store");
    return envelope(await o.service.read(), r);
  });
  app.post(
    "/api/v1/platform/collection-intake",
    {
      bodyLimit: 4096,
      preValidation: async (r) => {
        const b = r.body as Record<string, unknown> | null;
        if (
          !b ||
          Array.isArray(b) ||
          typeof b !== "object" ||
          typeof b.enabled !== "boolean" ||
          typeof b.reason !== "string" ||
          b.reason.trim().length < 2 ||
          b.reason.length > 500 ||
          (b.intake_scope !== undefined &&
            (!b.enabled || !["all", "amazon_product"].includes(String(b.intake_scope)))) ||
          (b.resume_account_scope !== undefined &&
            (!b.enabled ||
              !["original", "primary_account"].includes(String(b.resume_account_scope)))) ||
          (b.resume_account_id !== undefined &&
            (!b.enabled || b.resume_account_scope !== "primary_account")) ||
          Object.keys(b).some(
            (k) =>
              ![
                "enabled",
                "reason",
                "resume_operation_id",
                "intake_scope",
                "resume_account_scope",
                "resume_account_id",
              ].includes(k),
          )
        )
          throw new ApiError(
            400,
            "collection_intake_input_invalid",
            "自动采集设置无效。",
            "填写操作原因后重新确认。",
          );
      },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["enabled", "reason"],
          properties: {
            enabled: { type: "boolean" },
            intake_scope: { type: "string", enum: ["all", "amazon_product"] },
            resume_account_scope: { type: "string", enum: ["original", "primary_account"] },
            resume_account_id: { type: "string", format: "uuid" },
            reason: { type: "string", minLength: 2, maxLength: 500, pattern: "\\S.*\\S" },
            resume_operation_id: { type: "string", format: "uuid" },
          },
          allOf: [
            {
              if: {
                required: ["resume_account_scope"],
                properties: { resume_account_scope: { const: "primary_account" } },
              },
              then: { required: ["resume_account_id"] },
            },
            {
              if: { properties: { enabled: { const: true } } },
              then: { required: ["resume_operation_id", "intake_scope"] },
            },
          ],
        },
      },
    },
    async (r, reply) => {
      if (r.headers.origin !== o.webOrigin)
        throw new ApiError(403, "origin_forbidden", "请求来源不允许。", "从本平台页面重试。");
      const actorId = await actor(r);
      requireCrawlerWritesEnabled(o.accountReadRehearsal);
      const body = r.body as Parameters<CollectionIntakeService["update"]>[0];
      reply.header("cache-control", "private, no-store");
      return envelope(
        await o.service.update(body, {
          actorId,
          ...ids(r),
          idempotencyKey: requireIdempotencyKey(r),
        }),
        r,
      );
    },
  );
}
