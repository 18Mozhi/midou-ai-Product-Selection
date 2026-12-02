import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  openSync,
  closeSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  fsyncSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { openCredential, sealCredential } from "./index.js";

export class AiSettingsError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
export interface AiProviderConfig {
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
}
export interface AiProviderSettings extends AiProviderConfig {
  version: number;
  updatedAt: string | null;
  updatedBy: string | null;
  source: "environment" | "administrator";
}
export function aiProviderSettingsFile(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()) {
  const production = env.NODE_ENV === "production";
  const fixed = "/www/wwwroot/ai选品/config/ai-provider-settings.json";
  const file =
    env.AI_PROVIDER_SETTINGS_FILE ||
    (production ? fixed : resolve(cwd, "runtime/ai-provider-settings.json"));
  if (production && file !== fixed) throw new AiSettingsError("ai_settings_path_invalid");
  return resolve(file);
}
const invalid = () => {
  throw new AiSettingsError("ai_settings_input_invalid");
};
function bounded(value: unknown, max: number): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    /[\u0000-\u001f\u007f]/u.test(value)
  )
    return invalid();
  return value.trim();
}
export function validateAiProvider(input: unknown): AiProviderConfig {
  const x = input as AiProviderConfig;
  if (!x || typeof x !== "object" || Array.isArray(x)) return invalid();
  const provider = bounded(x.provider, 80),
    model = bounded(x.model, 160);
  const raw = bounded(x.baseUrl, 500);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return invalid();
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /\\/.test(raw)
  )
    return invalid();
  if (
    !Number.isInteger(x.timeoutMs) ||
    x.timeoutMs < 1000 ||
    x.timeoutMs > 300000 ||
    typeof x.apiKey !== "string" ||
    x.apiKey.length > 4096 ||
    /[\u0000-\u0020\u007f]/u.test(x.apiKey)
  )
    return invalid();
  return {
    provider,
    model,
    baseUrl: url.href.replace(/\/+$/u, ""),
    apiKey: x.apiKey,
    timeoutMs: x.timeoutMs,
  };
}
export function publicAiSettings(value: AiProviderSettings) {
  const { apiKey, ...safe } = value;
  return { ...safe, keyConfigured: Boolean(apiKey), protocol: "openai-compatible" as const };
}
/** Shared by API and Worker. No business database, plaintext key, or stale process cache. */
export class AiProviderSettingsStore {
  constructor(
    readonly file: string,
    private readonly master: string,
    private readonly keyVersion: string,
    private readonly fallback: AiProviderConfig,
  ) {}
  private checkFile(file = this.file) {
    const stat = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.size > 1048576 ||
      (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
    )
      throw new AiSettingsError("ai_settings_file_unsafe");
    if (realpathSync(file) !== resolve(file)) throw new AiSettingsError("ai_settings_file_unsafe");
  }
  read(): AiProviderSettings {
    if (!existsSync(this.file)) {
      // Broken links must not silently fall back to environment configuration.
      try {
        lstatSync(this.file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT")
          return {
            provider: this.fallback.provider,
            baseUrl: this.fallback.baseUrl,
            model: this.fallback.model,
            apiKey: this.fallback.apiKey,
            timeoutMs: this.fallback.timeoutMs,
            version: 0,
            source: "environment",
            updatedAt: null,
            updatedBy: null,
          };
        throw e;
      }
      throw new AiSettingsError("ai_settings_file_unsafe");
    }
    try {
      this.checkFile();
      const envelope = JSON.parse(readFileSync(this.file, "utf8"));
      if (
        ![1, 2].includes(envelope.schema) ||
        envelope.keyVersion !== this.keyVersion ||
        !Number.isSafeInteger(envelope.version) ||
        envelope.version < 1
      )
        throw new Error();
      const value = JSON.parse(
        openCredential(
          {
            assetId: "platform-ai-provider",
            assetVersion: envelope.version,
            kind: "ai_provider",
            keyVersion: envelope.keyVersion,
            fingerprint: "",
            nonce: Buffer.from(envelope.nonce, "base64"),
            authTag: Buffer.from(envelope.tag, "base64"),
            ciphertext: Buffer.from(envelope.ciphertext, "base64"),
          },
          this.master,
        ).value,
      );
      if (
        value.version !== envelope.version ||
        value.source !== "administrator" ||
        value.chinaProcessingConfirmed !== true ||
        typeof value.updatedAt !== "string" ||
        typeof value.updatedBy !== "string"
      )
        throw new Error();
      return {
        ...validateAiProvider(value),
        version: value.version,
        source: "administrator",
        updatedAt: value.updatedAt,
        updatedBy: value.updatedBy,
      };
    } catch {
      throw new AiSettingsError("ai_settings_unreadable");
    }
  }
  private archived(): AiProviderSettings[] {
    const current = this.read();
    if (current.version === 0) return [];
    const envelope = JSON.parse(readFileSync(this.file, "utf8"));
    const document = JSON.parse(
      openCredential(
        {
          assetId: "platform-ai-provider",
          assetVersion: envelope.version,
          kind: "ai_provider",
          keyVersion: envelope.keyVersion,
          fingerprint: "",
          nonce: Buffer.from(envelope.nonce, "base64"),
          authTag: Buffer.from(envelope.tag, "base64"),
          ciphertext: Buffer.from(envelope.ciphertext, "base64"),
        },
        this.master,
      ).value,
    );
    const history = document.history ?? [];
    if (!Array.isArray(history) || history.length > 1000)
      throw new AiSettingsError("ai_settings_history_unreadable");
    let previous = -1;
    return history.map((entry) => {
      if (
        !Number.isSafeInteger(entry.version) ||
        entry.version <= previous ||
        entry.version >= current.version ||
        !["environment", "administrator"].includes(entry.source) ||
        !(entry.updatedAt === null || typeof entry.updatedAt === "string") ||
        !(entry.updatedBy === null || typeof entry.updatedBy === "string")
      )
        throw new AiSettingsError("ai_settings_history_unreadable");
      previous = entry.version;
      return {
        ...validateAiProvider(entry),
        version: entry.version,
        updatedAt: entry.updatedAt,
        updatedBy: entry.updatedBy,
        source: entry.source,
      } as AiProviderSettings;
    });
  }
  history() {
    const before = this.read();
    const history = this.archived();
    const current = this.read();
    if (before.version !== current.version)
      throw new AiSettingsError("ai_settings_version_conflict");
    return [...history, current].reverse().map(publicAiSettings);
  }
  preview(input: unknown): AiProviderConfig {
    const x = input as Record<string, unknown>;
    const allowed = [
      "expectedVersion",
      "provider",
      "baseUrl",
      "model",
      "apiKey",
      "clearApiKey",
      "timeoutMs",
      "chinaProcessingConfirmed",
    ];
    if (
      !x ||
      typeof x !== "object" ||
      Array.isArray(x) ||
      Object.keys(x).some((k) => !allowed.includes(k)) ||
      x.chinaProcessingConfirmed !== true ||
      !Number.isSafeInteger(x.expectedVersion) ||
      typeof x.clearApiKey !== "boolean" ||
      (x.apiKey !== undefined && typeof x.apiKey !== "string")
    )
      return invalid();
    const before = this.read();
    if (before.version !== x.expectedVersion)
      throw new AiSettingsError("ai_settings_version_conflict");
    const key = x.apiKey as string | undefined;
    const candidate = validateAiProvider({
      ...x,
      apiKey: key || (x.clearApiKey ? "" : before.apiKey),
    });
    if (x.clearApiKey && key) return invalid();
    if (candidate.baseUrl !== before.baseUrl.replace(/\/+$/u, "") && !key && !x.clearApiKey)
      throw new AiSettingsError("ai_settings_key_confirmation_required");
    return candidate;
  }
  restore(
    version: number,
    expectedVersion: number,
    actorId: string,
    confirmed: boolean,
    auditId?: string,
  ) {
    if (!Number.isSafeInteger(version) || confirmed !== true) return invalid();
    const entry = this.archived().find((x) => x.version === version);
    if (!entry) throw new AiSettingsError("ai_settings_history_not_found");
    return this.save(
      {
        provider: entry.provider,
        baseUrl: entry.baseUrl,
        model: entry.model,
        apiKey: entry.apiKey,
        timeoutMs: entry.timeoutMs,
        clearApiKey: !entry.apiKey,
        expectedVersion,
        chinaProcessingConfirmed: true,
      },
      actorId,
      auditId,
    );
  }
  save(input: unknown, actorId: string, auditId?: string): AiProviderSettings {
    const x = input as Record<string, unknown>;
    const allowed = [
      "expectedVersion",
      "provider",
      "baseUrl",
      "model",
      "apiKey",
      "clearApiKey",
      "timeoutMs",
      "chinaProcessingConfirmed",
    ];
    if (
      !x ||
      typeof x !== "object" ||
      Array.isArray(x) ||
      Object.keys(x).some((k) => !allowed.includes(k)) ||
      x.chinaProcessingConfirmed !== true ||
      !Number.isSafeInteger(x.expectedVersion) ||
      typeof x.clearApiKey !== "boolean" ||
      (x.apiKey !== undefined && typeof x.apiKey !== "string")
    )
      return invalid();
    const parent = dirname(this.file);
    if (realpathSync(parent) !== resolve(parent))
      throw new AiSettingsError("ai_settings_path_invalid");
    // The protected config directory already exists; never create an alternate production root.
    let lock: number;
    try {
      lock = openSync(this.file + ".lock", "wx", 0o600);
    } catch {
      throw new AiSettingsError("ai_settings_busy");
    }
    let temporary: string | undefined;
    try {
      const before = this.read();
      if (before.version !== x.expectedVersion)
        throw new AiSettingsError("ai_settings_version_conflict");
      const key = x.apiKey as string | undefined;
      const candidate = validateAiProvider({
        ...x,
        apiKey: key || (x.clearApiKey ? "" : before.apiKey),
      });
      if (x.clearApiKey && key) return invalid();
      if (candidate.baseUrl !== before.baseUrl.replace(/\/+$/u, "") && !key && !x.clearApiKey)
        throw new AiSettingsError("ai_settings_key_confirmation_required");
      const value = {
        ...candidate,
        version: before.version + 1,
        source: "administrator" as const,
        updatedAt: new Date().toISOString(),
        updatedBy: actorId,
        auditId,
        chinaProcessingConfirmed: true,
        history: [...this.archived(), before],
      };
      const sealed = sealCredential(
        { encoding: "utf8", value: JSON.stringify(value) },
        this.master,
        {
          assetId: "platform-ai-provider",
          assetVersion: value.version,
          kind: "ai_provider",
          keyVersion: this.keyVersion,
        },
      );
      const envelope = JSON.stringify({
        schema: 2,
        version: value.version,
        keyVersion: this.keyVersion,
        nonce: sealed.nonce.toString("base64"),
        tag: sealed.authTag.toString("base64"),
        ciphertext: sealed.ciphertext.toString("base64"),
      });
      if (value.history.length > 1000 || Buffer.byteLength(envelope) > 1048576)
        throw new AiSettingsError("ai_settings_history_full");
      temporary = this.file + "." + randomUUID() + ".tmp";
      const fd = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(fd, envelope);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (existsSync(this.file)) this.checkFile();
      renameSync(temporary, this.file);
      temporary = undefined;
      return this.read();
    } finally {
      if (temporary) unlinkSync(temporary);
      closeSync(lock);
      unlinkSync(this.file + ".lock");
    }
  }
}
