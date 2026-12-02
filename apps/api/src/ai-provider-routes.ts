import { randomUUID } from "node:crypto";
import type { AuditRepository } from "@scoutops/audit";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { LocalAuthService } from "@scoutops/auth";
import type { AuthorizationService } from "@scoutops/authorization";
import {
  AiProviderSettingsStore,
  AiSettingsError,
  aiProviderFetch,
  publicAiSettings,
  resolveAiEndpoint,
} from "@scoutops/credentials";
import { sessionToken } from "./auth-routes.js";
import { ApiError } from "./api-foundation.js";

export function registerAiProviderRoutes(
  app: FastifyInstance,
  o: {
    store: AiProviderSettingsStore;
    audit: Pick<AuditRepository, "append">;
    auth: LocalAuthService;
    authorization: AuthorizationService;
    secureCookie: boolean;
    webOrigin: string;
  },
) {
  const actor = async (r: FastifyRequest, write = false) => {
    if (write && r.headers.origin !== o.webOrigin)
      throw new ApiError(403, "origin_forbidden", "请求来源不允许。", "从本平台重新操作。");
    const a = await o.auth.authenticate(sessionToken(r, o.secureCookie));
    await o.authorization.authorize({
      actorId: a.user.id,
      capability: "platform:superadmin",
      surface: "api",
      requestId: String(r.headers["x-request-id"]),
      traceId: String(r.headers["x-trace-id"]),
    });
    return a.user.id;
  };
  const run = async (fn: () => unknown) => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const code = error instanceof AiSettingsError ? error.code : "ai_settings_unavailable";
      throw new ApiError(
        code.includes("conflict") || code.includes("busy")
          ? 409
          : code.includes("input") ||
              code.includes("confirmation") ||
              code.includes("forbidden") ||
              code.includes("https")
            ? 422
            : 503,
        code,
        code.includes("conflict") ? "配置已被其他管理员更新，未覆盖。" : "AI 配置操作未完成。",
        "重新读取配置；检查地址、模型、密钥及受限配置文件权限。不要反复提交未知结果。",
      );
    }
  };
  const envelope = (data: unknown, r: FastifyRequest) => ({
    data,
    request_id: String(r.headers["x-request-id"]),
    trace_id: String(r.headers["x-trace-id"]),
  });
  app.get("/api/v1/platform/ai-provider-settings", async (r, reply) => {
    await actor(r);
    reply.header("cache-control", "private, no-store");
    return envelope(await run(() => publicAiSettings(o.store.read())), r);
  });
  app.put("/api/v1/platform/ai-provider-settings", { bodyLimit: 12000 }, async (r, reply) => {
    const id = await actor(r, true);
    reply.header("cache-control", "private, no-store");
    return envelope(
      await run(async () => {
        const x = r.body as { baseUrl?: unknown };
        if (typeof x?.baseUrl !== "string") throw new AiSettingsError("ai_settings_input_invalid");
        let url: URL;
        try {
          url = new URL(x.baseUrl);
        } catch {
          throw new AiSettingsError("ai_settings_input_invalid");
        }
        await resolveAiEndpoint(url);
        const auditId = randomUUID();
        await o.audit.append({
          id: auditId,
          organization_id: null,
          workspace_id: null,
          actor_id: id,
          action: "ai_provider.configuration_change_requested",
          resource_type: "ai_provider_settings",
          resource_id: null,
          outcome: "succeeded",
          request_id: String(r.headers["x-request-id"]),
          trace_id: String(r.headers["x-trace-id"]),
          metadata: {
            expected_version: Number.isSafeInteger(
              (r.body as { expectedVersion?: unknown }).expectedVersion,
            )
              ? (r.body as { expectedVersion: number }).expectedVersion
              : null,
          },
          occurred_at: new Date(),
          schema_version: 1,
        });
        const saved = o.store.save(r.body, id, auditId);
        return publicAiSettings(saved);
      }),
      r,
    );
  });
  // Explicit metadata probe only: no inference, model management or business payload.
  app.post("/api/v1/platform/ai-provider-settings/check", async (r, reply) => {
    await actor(r, true);
    reply.header("cache-control", "private, no-store");
    return envelope(
      await run(async () => {
        const config = o.store.read();
        const response = await aiProviderFetch(config.baseUrl.replace(/\/+$/u, "") + "/models", {
          signal: AbortSignal.timeout(Math.min(config.timeoutMs, 15000)),
          headers: config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {},
        });
        if (!response.ok)
          return {
            reachable: false,
            modelListed: false,
            status: response.status,
            inferenceVerified: false,
          };
        const body = (await response.json()) as { data?: { id?: string }[] };
        return {
          reachable: Array.isArray(body.data),
          modelListed: Array.isArray(body.data) && body.data.some((x) => x.id === config.model),
          status: response.status,
          inferenceVerified: false,
        };
      }),
      r,
    );
  });
  app.get("/api/v1/platform/ai-provider-settings/history", async (r, reply) => {
    await actor(r);
    reply.header("cache-control", "private, no-store");
    return envelope(await run(() => o.store.history()), r);
  });
  app.post(
    "/api/v1/platform/ai-provider-settings/restore",
    { bodyLimit: 2000 },
    async (r, reply) => {
      const id = await actor(r, true);
      reply.header("cache-control", "private, no-store");
      return envelope(
        await run(async () => {
          const x = r.body as {
            version: number;
            expectedVersion: number;
            chinaProcessingConfirmed: boolean;
          };
          if (
            !x ||
            Object.keys(x).some(
              (k) => !["version", "expectedVersion", "chinaProcessingConfirmed"].includes(k),
            ) ||
            !Number.isSafeInteger(x.version) ||
            !Number.isSafeInteger(x.expectedVersion) ||
            x.chinaProcessingConfirmed !== true
          )
            throw new AiSettingsError("ai_settings_input_invalid");
          const target = o.store.history().find((h) => h.version === x.version);
          if (!target) throw new AiSettingsError("ai_settings_history_not_found");
          await resolveAiEndpoint(new URL(target.baseUrl));
          const auditId = randomUUID();
          await o.audit.append({
            id: auditId,
            organization_id: null,
            workspace_id: null,
            actor_id: id,
            action: "ai_provider.configuration_restore_requested",
            resource_type: "ai_provider_settings",
            resource_id: null,
            outcome: "succeeded",
            request_id: String(r.headers["x-request-id"]),
            trace_id: String(r.headers["x-trace-id"]),
            metadata: { expected_version: x.expectedVersion, restore_version: x.version },
            occurred_at: new Date(),
            schema_version: 1,
          });
          return publicAiSettings(o.store.restore(x.version, x.expectedVersion, id, true, auditId));
        }),
        r,
      );
    },
  );
  for (const operation of ["models", "test"] as const) {
    app.post(
      `/api/v1/platform/ai-provider-settings/${operation}`,
      { bodyLimit: 12000 },
      async (r, reply) => {
        await actor(r, true);
        reply.header("cache-control", "private, no-store");
        return envelope(
          await run(async () => {
            const input = r.body as Record<string, unknown>;
            const config = o.store.preview(
              operation === "models" && input && input.model === ""
                ? { ...input, model: "models-list-only" }
                : input,
            );
            const started = Date.now();
            const response = await aiProviderFetch(
              config.baseUrl.replace(/\/+$/u, "") +
                (operation === "models" ? "/models" : "/chat/completions"),
              {
                method: operation === "models" ? "GET" : "POST",
                signal: AbortSignal.timeout(Math.min(config.timeoutMs, 15000)),
                headers: {
                  ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
                  ...(operation === "test" ? { "content-type": "application/json" } : {}),
                },
                ...(operation === "test"
                  ? {
                      body: JSON.stringify({
                        model: config.model,
                        messages: [
                          {
                            role: "user",
                            content: "Reply with exactly SCOUTOPS_AI_OK and nothing else.",
                          },
                        ],
                        max_tokens: 32,
                        stream: false,
                      }),
                    }
                  : {}),
              },
            );
            const status = response.status,
              elapsedMs = Date.now() - started;
            if (!response.ok)
              return {
                reachable: false,
                status,
                elapsedMs,
                models: [],
                inferenceVerified: false,
                errorCode: "provider_http_error",
              };
            let body: {
              data?: { id?: unknown }[];
              choices?: { message?: { content?: unknown } }[];
            };
            try {
              body = await response.json();
            } catch {
              return {
                reachable: false,
                status,
                elapsedMs,
                models: [],
                inferenceVerified: false,
                errorCode: "provider_response_invalid",
              };
            }
            if (operation === "models") {
              if (!Array.isArray(body?.data))
                return {
                  reachable: false,
                  status,
                  elapsedMs,
                  models: [],
                  inferenceVerified: false,
                  errorCode: "model_list_invalid",
                };
              const ids = [
                ...new Set(
                  body.data
                    .map((m) => m?.id)
                    .filter(
                      (id): id is string =>
                        typeof id === "string" &&
                        id.length > 0 &&
                        id.length <= 160 &&
                        id.trim() === id &&
                        !/[\u0000-\u001f\u007f]/u.test(id),
                    ),
                ),
              ];
              return {
                reachable: true,
                status,
                elapsedMs,
                models: ids.slice(0, 1000).map((id) => ({ id })),
                truncated: ids.length > 1000,
                inferenceVerified: false,
              };
            }
            const inferenceVerified =
              typeof body?.choices?.[0]?.message?.content === "string" &&
              body.choices[0].message.content.trim() === "SCOUTOPS_AI_OK";
            return {
              reachable: true,
              status,
              elapsedMs,
              inferenceVerified,
              errorCode: inferenceVerified ? null : "inference_response_invalid",
              configurationSaved: false,
            };
          }),
          r,
        );
      },
    );
  }
}
