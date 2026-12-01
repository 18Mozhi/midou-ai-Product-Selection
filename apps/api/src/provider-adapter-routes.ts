import type { FastifyInstance, FastifyRequest } from "fastify";
import type { LocalAuthService } from "@scoutops/auth";
import type { AuthorizationService } from "@scoutops/authorization";
import type { ProviderAdapterService } from "./provider-adapter-service.js";
import { sessionToken } from "./auth-routes.js";
import { ApiError, requireIdempotencyKey } from "./api-foundation.js";

export interface ProviderAdapterRouteOptions {
  service: ProviderAdapterService;
  authorization: AuthorizationService;
  auth: LocalAuthService;
  secureCookie: boolean;
  webOrigin: string;
  monitor?: {
    snapshot(): {
      status: string;
      interval_ms: number;
      last_tick_at: string | null;
      last_probe_at: string | null;
      last_error_code: string | null;
    };
  };
}
const ids = (request: FastifyRequest) => ({
  requestId: request.headers["x-request-id"]!.toString(),
  traceId: request.headers["x-trace-id"]!.toString(),
});
const envelope = (data: unknown, request: FastifyRequest) => ({
  data,
  request_id: ids(request).requestId,
  trace_id: ids(request).traceId,
});

export function registerProviderAdapterRoutes(
  app: FastifyInstance,
  options: ProviderAdapterRouteOptions,
) {
  const actor = async (request: FastifyRequest) => {
    const authenticated = await options.auth.authenticate(
      sessionToken(request, options.secureCookie),
    );
    await options.authorization.authorize({
      actorId: authenticated.user.id,
      capability: "provider:configure",
      surface: "api",
      ...ids(request),
    });
    return { actorId: authenticated.user.id, sessionId: authenticated.session.id };
  };
  app.get("/api/v1/platform/provider-adapters", async (request, reply) => {
    await actor(request);
    reply.header("cache-control", "private, no-store");
    return envelope(await options.service.list(), request);
  });
  app.get("/api/v1/platform/provider-adapters/status", async (request, reply) => {
    await actor(request);
    reply.header("cache-control", "private, no-store");
    return {
      ...envelope(await options.service.status(), request),
      meta: {
        monitor: options.monitor?.snapshot() ?? {
          status: "disabled",
          interval_ms: 300000,
          last_tick_at: null,
          last_probe_at: null,
          last_error_code: null,
        },
      },
    };
  });
  app.post("/api/v1/platform/provider-adapters/:providerId/health-check", async (request) => {
    if (request.headers.origin !== options.webOrigin)
      throw new ApiError(403, "origin_forbidden", "请求来源不允许。", "从 ScoutOps 页面重试。");
    const actorContext = await actor(request);
    const providerId = (request.params as { providerId: string }).providerId;
    return envelope(
      await options.service.probe(providerId, {
        ...actorContext,
        idempotencyKey: requireIdempotencyKey(request),
        ...ids(request),
      }),
      request,
    );
  });
}
