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

/** Single bounded synthetic probe, never a business-model budget or retry policy. */
export const AI_PROBE_MAX_TOKENS = 1024;
export function inspectAiProbeResponse(input: unknown) {
  const object = (value: unknown): value is Record<string, unknown> =>
    Boolean(value && typeof value === "object" && !Array.isArray(value));
  const root = object(input) ? input : undefined;
  const choice =
    Array.isArray(root?.choices) && root.choices.length === 1 && object(root.choices[0])
      ? root.choices[0]
      : undefined;
  const message = object(choice?.message) ? choice.message : undefined;
  const content = message?.content,
    reasoning = message?.reasoning_content;
  const finish = choice?.finish_reason;
  const knownReasons = [
    "stop",
    "length",
    "tool_calls",
    "function_call",
    "content_filter",
    "sensitive",
    "network_error",
    "model_context_window_exceeded",
  ];
  const diagnostics = {
    finishReason:
      finish === undefined || finish === null
        ? null
        : typeof finish === "string" && knownReasons.includes(finish)
          ? finish
          : "other",
    contentType:
      content === undefined
        ? "missing"
        : content === null
          ? "null"
          : Array.isArray(content)
            ? "array"
            : typeof content,
    answerCharacters: typeof content === "string" ? Math.min(content.length, 65536) : 0,
    reasoningPresent: typeof reasoning === "string" && reasoning.trim().length > 0,
    reasoningCharacters: typeof reasoning === "string" ? Math.min(reasoning.length, 65536) : 0,
  };
  let errorCode: string | null = null;
  if (!root || !choice || !message || (root.error !== undefined && root.error !== null))
    errorCode = "inference_response_invalid";
  else if (finish === "length") errorCode = "inference_response_truncated";
  else if (
    finish === "content_filter" ||
    finish === "sensitive" ||
    (message.refusal !== undefined && message.refusal !== null && message.refusal !== "")
  )
    errorCode = "inference_refused";
  else if (
    finish === "tool_calls" ||
    finish === "function_call" ||
    (message.tool_calls !== undefined &&
      (!Array.isArray(message.tool_calls) || message.tool_calls.length > 0))
  )
    errorCode = "inference_tool_call";
  else if (finish === "network_error" || finish === "model_context_window_exceeded")
    errorCode = "inference_provider_terminated";
  else if (
    (message.role !== undefined && message.role !== "assistant") ||
    (finish !== undefined && finish !== "stop") ||
    (content !== undefined && content !== null && typeof content !== "string")
  )
    errorCode = "inference_response_invalid";
  else if (typeof content !== "string" || !content.trim())
    errorCode = diagnostics.reasoningPresent
      ? "inference_reasoning_only"
      : "inference_empty_response";
  else if (content.trim() !== "SCOUTOPS_AI_OK") errorCode = "inference_response_mismatch";
  return {
    inferenceVerified: errorCode === null,
    responseComplete: errorCode === null || errorCode === "inference_response_mismatch",
    errorCode,
    diagnostics,
  };
}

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
        code === "ai_configuration_not_found"
          ? 404
          : code.includes("conflict") || code.includes("busy")
            ? 409
            : code.includes("input") ||
                code.includes("confirmation") ||
                code.includes("forbidden") ||
                code.includes("https")
              ? 422
              : 503,
        code,
        code.includes("permission_denied")
          ? "AI 配置未保存：服务运行账号没有配置目录写权限。"
          : code.includes("busy")
            ? "AI 配置正在被其他操作使用，本次未取得保存锁。"
            : code.includes("conflict")
              ? "配置版本已变化，请重新读取后核对。"
              : code.includes("directory_missing")
                ? "AI 配置专用目录尚未部署，本次未保存。"
                : "AI 配置操作未完成。",
        code.includes("permission_denied") || code.includes("directory_missing")
          ? "请由管理员修复 AI 专用目录的部署权限；不要修改密钥或放宽整个配置目录权限。"
          : code.includes("busy") || code.includes("conflict")
            ? "请重新读取配置后核对，不要反复提交。"
            : "重新读取配置；检查地址、模型、密钥及受限配置文件权限。不要反复提交未知结果。",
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
  const configurations = () => o.store.configurations();
  app.get("/api/v1/platform/ai-provider-settings/configurations", async (r, reply) => {
    await actor(r);
    reply.header("cache-control", "private, no-store");
    return envelope(await run(() => configurations().list()), r);
  });
  app.post(
    "/api/v1/platform/ai-provider-settings/configurations",
    { bodyLimit: 14000 },
    async (r, reply) => {
      const id = await actor(r, true);
      reply.header("cache-control", "private, no-store");
      return envelope(
        await run(async () => {
          const body = r.body as { baseUrl?: unknown; expectedRevision?: unknown };
          if (typeof body?.baseUrl !== "string")
            throw new AiSettingsError("ai_settings_input_invalid");
          await resolveAiEndpoint(new URL(body.baseUrl));
          const auditId = randomUUID();
          await o.audit.append({
            id: auditId,
            organization_id: null,
            workspace_id: null,
            actor_id: id,
            action: "ai_provider.model_configuration_save_requested",
            resource_type: "ai_model_configuration",
            resource_id: null,
            outcome: "succeeded",
            request_id: String(r.headers["x-request-id"]),
            trace_id: String(r.headers["x-trace-id"]),
            metadata: {
              expected_revision: Number.isSafeInteger(body.expectedRevision)
                ? body.expectedRevision
                : null,
            },
            occurred_at: new Date(),
            schema_version: 1,
          });
          return configurations().save(r.body, id, auditId);
        }),
        r,
      );
    },
  );
  app.post(
    "/api/v1/platform/ai-provider-settings/configurations/:id/use",
    { bodyLimit: 2000 },
    async (r, reply) => {
      const actorId = await actor(r, true);
      reply.header("cache-control", "private, no-store");
      return envelope(
        await run(async () => {
          const body = r.body as { expectedRevision: number; expectedVersion: number };
          if (
            !body ||
            Object.keys(body).some(
              (key) => !["expectedRevision", "expectedVersion"].includes(key),
            ) ||
            !Number.isSafeInteger(body.expectedRevision) ||
            !Number.isSafeInteger(body.expectedVersion)
          )
            throw new AiSettingsError("ai_settings_input_invalid");
          const id = String((r.params as { id: string }).id),
            registry = configurations();
          await resolveAiEndpoint(new URL(registry.endpoint(id, body.expectedRevision)));
          const auditId = randomUUID();
          await o.audit.append({
            id: auditId,
            organization_id: null,
            workspace_id: null,
            actor_id: actorId,
            action: "ai_provider.configuration_use_requested",
            resource_type: "ai_model_configuration",
            resource_id: id,
            outcome: "succeeded",
            request_id: String(r.headers["x-request-id"]),
            trace_id: String(r.headers["x-trace-id"]),
            metadata: {
              configuration_id: id,
              expected_revision: body.expectedRevision,
              expected_version: body.expectedVersion,
            },
            occurred_at: new Date(),
            schema_version: 1,
          });
          return registry.activate(
            id,
            body.expectedRevision,
            body.expectedVersion,
            actorId,
            auditId,
          );
        }),
        r,
      );
    },
  );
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
            const { configurationId, expectedRevision, ...draft } = input ?? {};
            const preview =
              operation === "models" && draft.model === ""
                ? { ...draft, model: "models-list-only" }
                : draft;
            if (
              (configurationId === undefined) !== (expectedRevision === undefined) ||
              (configurationId !== undefined && typeof configurationId !== "string")
            )
              throw new AiSettingsError("ai_settings_input_invalid");
            const config =
              configurationId === undefined
                ? o.store.preview(preview)
                : configurations().preview(String(configurationId), expectedRevision, preview);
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
                        max_tokens: AI_PROBE_MAX_TOKENS,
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
            const result = inspectAiProbeResponse(body);
            return {
              reachable: true,
              status,
              elapsedMs,
              ...result,
              configurationSaved: false,
            };
          }),
          r,
        );
      },
    );
  }
}
