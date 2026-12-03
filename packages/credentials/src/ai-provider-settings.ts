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
/** Classify failure before a wx lock exists; never disguise permissions as contention. */
export function aiSettingsLockError(error: unknown, prefix: "ai_settings" | "ai_configurations") {
  const code = (error as NodeJS.ErrnoException)?.code;
  return new AiSettingsError(
    prefix +
      (code === "EEXIST"
        ? "_busy"
        : code === "EACCES" || code === "EPERM"
          ? "_permission_denied"
          : code === "ENOENT"
            ? "_directory_missing"
            : "_lock_failed"),
  );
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
  const legacy = "/www/wwwroot/ai选品/config/ai-provider-settings.json";
  const fixed = "/www/wwwroot/ai选品/config/ai-provider/ai-provider-settings.json";
  if (
    production &&
    [
      legacy,
      legacy + ".lock",
      legacy.replace(/\.json$/u, ".configurations.json"),
      legacy.replace(/\.json$/u, ".configurations.json.lock"),
    ].some((path) => {
      try {
        lstatSync(path);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    })
  )
    throw new AiSettingsError("ai_settings_legacy_location_requires_migration");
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
  configurations() {
    return new AiModelConfigurationStore(
      this.file.replace(/\.json$/u, "") + ".configurations.json",
      this.master,
      this.keyVersion,
      this,
    );
  }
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
  save(
    input: unknown,
    actorId: string,
    auditId?: string,
    archivePrevious = true,
  ): AiProviderSettings {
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
    try {
      if (realpathSync(parent) !== resolve(parent))
        throw new AiSettingsError("ai_settings_path_invalid");
    } catch (error) {
      if (error instanceof AiSettingsError) throw error;
      throw aiSettingsLockError(error, "ai_settings");
    }
    // The protected config directory already exists; never create an alternate production root.
    let lock: number;
    try {
      lock = openSync(this.file + ".lock", "wx", 0o600);
    } catch (error) {
      throw aiSettingsLockError(error, "ai_settings");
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
        history: archivePrevious ? [...this.archived(), before] : this.archived(),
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

interface SavedAiModelConfiguration extends AiProviderConfig {
  id: string;
  name: string;
  chinaProcessingConfirmed: true;
  updatedAt: string;
  updatedBy: string;
  auditId?: string;
}
interface ModelConfigurationDocument {
  revision: number;
  configurations: SavedAiModelConfiguration[];
  activeId: string | null;
  activeVersion: number | null;
}
/** Reusable named configurations, not snapshots of the active configuration history. */
export class AiModelConfigurationStore {
  constructor(
    readonly file: string,
    private readonly master: string,
    private readonly keyVersion: string,
    private readonly active: AiProviderSettingsStore,
  ) {}
  private check() {
    const stat = lstatSync(this.file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.size > 1048576 ||
      (process.platform !== "win32" && (stat.mode & 0o077) !== 0) ||
      realpathSync(this.file) !== resolve(this.file)
    )
      throw new AiSettingsError("ai_configurations_file_unsafe");
  }
  private read(): ModelConfigurationDocument {
    try {
      lstatSync(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { revision: 0, configurations: [], activeId: null, activeVersion: null };
      throw error;
    }
    try {
      this.check();
      const envelope = JSON.parse(readFileSync(this.file, "utf8"));
      if (
        envelope.schema !== 1 ||
        envelope.keyVersion !== this.keyVersion ||
        !Number.isSafeInteger(envelope.revision) ||
        envelope.revision < 1
      )
        throw new Error();
      const document = JSON.parse(
        openCredential(
          {
            assetId: "platform-ai-configurations",
            assetVersion: envelope.revision,
            kind: "ai_provider",
            keyVersion: envelope.keyVersion,
            fingerprint: "",
            nonce: Buffer.from(envelope.nonce, "base64"),
            authTag: Buffer.from(envelope.tag, "base64"),
            ciphertext: Buffer.from(envelope.ciphertext, "base64"),
          },
          this.master,
        ).value,
      ) as ModelConfigurationDocument;
      if (
        document.revision !== envelope.revision ||
        !Array.isArray(document.configurations) ||
        !(document.activeId === null || typeof document.activeId === "string") ||
        !(document.activeVersion === null || Number.isSafeInteger(document.activeVersion))
      )
        throw new Error();
      const ids = new Set<string>();
      for (const item of document.configurations) {
        if (
          !/^[a-f0-9-]{36}$/u.test(item.id) ||
          ids.has(item.id) ||
          item.chinaProcessingConfirmed !== true ||
          typeof item.updatedAt !== "string" ||
          typeof item.updatedBy !== "string"
        )
          throw new Error();
        bounded(item.name, 160);
        validateAiProvider(item);
        ids.add(item.id);
      }
      return document;
    } catch {
      throw new AiSettingsError("ai_configurations_unreadable");
    }
  }
  private locked<T>(operation: () => T): T {
    try {
      if (realpathSync(dirname(this.file)) !== resolve(dirname(this.file)))
        throw new AiSettingsError("ai_configurations_path_invalid");
    } catch (error) {
      if (error instanceof AiSettingsError) throw error;
      throw aiSettingsLockError(error, "ai_configurations");
    }
    let lock: number;
    try {
      lock = openSync(this.file + ".lock", "wx", 0o600);
    } catch (error) {
      throw aiSettingsLockError(error, "ai_configurations");
    }
    try {
      return operation();
    } finally {
      closeSync(lock);
      unlinkSync(this.file + ".lock");
    }
  }
  private write(document: ModelConfigurationDocument) {
    if (!Number.isSafeInteger(document.revision) || document.revision < 1)
      throw new AiSettingsError("ai_configurations_revision_conflict");
    const sealed = sealCredential(
      { encoding: "utf8", value: JSON.stringify(document) },
      this.master,
      {
        assetId: "platform-ai-configurations",
        assetVersion: document.revision,
        kind: "ai_provider",
        keyVersion: this.keyVersion,
      },
    );
    const bytes = JSON.stringify({
      schema: 1,
      revision: document.revision,
      keyVersion: this.keyVersion,
      nonce: sealed.nonce.toString("base64"),
      tag: sealed.authTag.toString("base64"),
      ciphertext: sealed.ciphertext.toString("base64"),
    });
    if (Buffer.byteLength(bytes) > 1048576) throw new AiSettingsError("ai_configurations_full");
    let temporary: string | undefined = this.file + "." + randomUUID() + ".tmp";
    let created = false;
    try {
      const fd = openSync(temporary, "wx", 0o600);
      created = true;
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        lstatSync(this.file);
        this.check();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      renameSync(temporary, this.file);
      temporary = undefined;
    } finally {
      if (temporary && created) unlinkSync(temporary);
    }
  }
  private revision(document: ModelConfigurationDocument, expected: unknown) {
    if (!Number.isSafeInteger(expected) || expected !== document.revision)
      throw new AiSettingsError("ai_configurations_revision_conflict");
  }
  private same(a: AiProviderConfig, b: AiProviderConfig) {
    return (["provider", "baseUrl", "model", "timeoutMs", "apiKey"] as const).every(
      (key) => a[key] === b[key],
    );
  }
  list() {
    const before = this.active.read(),
      document = this.read(),
      after = this.active.read();
    if (before.version !== after.version) throw new AiSettingsError("ai_settings_version_conflict");
    const matches = document.configurations.filter((item) => this.same(item, after));
    const marked = matches.find(
      (item) => item.id === document.activeId && document.activeVersion === after.version,
    );
    const activeId = marked?.id ?? (matches.length === 1 ? matches[0]!.id : null);
    return {
      revision: document.revision,
      activeConfigurationId: activeId,
      configurations: document.configurations.map((item) => ({
        id: item.id,
        name: item.name,
        provider: item.provider,
        baseUrl: item.baseUrl,
        model: item.model,
        timeoutMs: item.timeoutMs,
        keyConfigured: Boolean(item.apiKey),
        updatedAt: item.updatedAt,
        active: item.id === activeId,
      })),
    };
  }
  endpoint(id: string, expectedRevision: unknown) {
    const document = this.read();
    this.revision(document, expectedRevision);
    const profile = document.configurations.find((item) => item.id === id);
    if (!profile) throw new AiSettingsError("ai_configuration_not_found");
    return profile.baseUrl;
  }
  preview(id: string, expectedRevision: unknown, input: unknown): AiProviderConfig {
    const document = this.read();
    this.revision(document, expectedRevision);
    const profile = document.configurations.find((item) => item.id === id);
    if (!profile) throw new AiSettingsError("ai_configuration_not_found");
    const x = input as Record<string, unknown>;
    // Reuse the active draft validator for all shape/version/confirmation checks,
    // but resolve a blank secret only from this configuration's bound endpoint.
    const rawKey = x?.apiKey;
    if ((rawKey !== undefined && typeof rawKey !== "string") || typeof x?.clearApiKey !== "boolean")
      return invalid();
    if (x?.clearApiKey && rawKey) return invalid();
    const target =
      typeof x?.baseUrl === "string" ? new URL(x.baseUrl).href.replace(/\/+$/u, "") : "";
    if (target !== profile.baseUrl && !rawKey && !x?.clearApiKey)
      throw new AiSettingsError("ai_settings_key_confirmation_required");
    const key = rawKey || (x.clearApiKey ? "" : profile.apiKey);
    return this.active.preview({ ...x, apiKey: key, clearApiKey: !key });
  }
  save(input: unknown, actorId: string, auditId: string) {
    const x = input as Record<string, unknown>;
    if (
      !x ||
      typeof x !== "object" ||
      Array.isArray(x) ||
      Object.keys(x).some(
        (key) =>
          ![
            "id",
            "name",
            "expectedRevision",
            "expectedVersion",
            "provider",
            "baseUrl",
            "model",
            "apiKey",
            "clearApiKey",
            "timeoutMs",
            "chinaProcessingConfirmed",
          ].includes(key),
      )
    )
      return invalid();
    const name = bounded(x.name, 160);
    return this.locked(() => {
      const document = this.read();
      this.revision(document, x.expectedRevision);
      const { id: inputId, name: _name, expectedRevision: _revision, ...draft } = x;
      if (inputId !== undefined && typeof inputId !== "string") return invalid();
      if (!inputId && !draft.apiKey && draft.clearApiKey !== true)
        throw new AiSettingsError("ai_settings_key_confirmation_required");
      const candidate = inputId
        ? this.preview(String(inputId), x.expectedRevision, draft)
        : this.active.preview(draft);
      const entry: SavedAiModelConfiguration = {
        ...candidate,
        id: inputId ? String(inputId) : randomUUID(),
        name,
        chinaProcessingConfirmed: true,
        updatedAt: new Date().toISOString(),
        updatedBy: actorId,
        auditId,
      };
      const index = document.configurations.findIndex((item) => item.id === entry.id);
      if (index < 0) document.configurations.push(entry);
      else document.configurations[index] = entry;
      document.revision++;
      this.write(document);
      return { id: entry.id, ...this.list() };
    });
  }
  activate(
    id: string,
    expectedRevision: unknown,
    expectedVersion: unknown,
    actorId: string,
    auditId: string,
  ) {
    return this.locked(() => {
      const document = this.read();
      this.revision(document, expectedRevision);
      const entry = document.configurations.find((item) => item.id === id);
      if (!entry) throw new AiSettingsError("ai_configuration_not_found");
      const saved = this.active.save(
        {
          ...validateAiProvider(entry),
          clearApiKey: !entry.apiKey,
          expectedVersion,
          chinaProcessingConfirmed: entry.chinaProcessingConfirmed,
        },
        actorId,
        auditId,
        false,
      );
      // If this second atomic file write fails, the active config may already have
      // changed. Return an error and force readback; never retry or claim no switch.
      document.activeId = entry.id;
      document.activeVersion = saved.version;
      document.revision++;
      this.write(document);
      return { current: publicAiSettings(saved), ...this.list() };
    });
  }
}
