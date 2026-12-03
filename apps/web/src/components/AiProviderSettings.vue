<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { ApiClientError, createApiClient } from "../api-client";
import AppIcon from "./AppIcon.vue";
import PlatformHelp from "./PlatformHelp.vue";
const props = defineProps<{ apiBaseUrl: string; embedded?: boolean }>();
const request = createApiClient(props.apiBaseUrl || "/api/v1");
interface Settings {
  provider: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  version: number;
  source: string;
  keyConfigured: boolean;
  updatedAt: string | null;
}
interface ModelConfiguration {
  id: string;
  name: string;
  provider: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  keyConfigured: boolean;
  active: boolean;
}
interface ConfigurationList {
  revision: number;
  activeConfigurationId: string | null;
  configurations: ModelConfiguration[];
}
const configurations = ref<ConfigurationList>({
  revision: 0,
  activeConfigurationId: null,
  configurations: [],
});
const configurationNameInput = ref<HTMLInputElement | null>(null);
const editingId = ref(""),
  configurationName = ref("");
const current = ref<Settings | null>(null),
  busy = ref(false),
  message = ref(""),
  failed = ref(false),
  uncertain = ref(false),
  models = ref<{ id: string }[]>([]),
  modelsLoading = ref(false),
  modelsMessage = ref(""),
  modelsFailed = ref(false),
  manualModel = ref(false);
const form = reactive({
  provider: "",
  baseUrl: "",
  model: "",
  timeoutMs: 30000,
  apiKey: "",
  clearApiKey: false,
  chinaProcessingConfirmed: false,
});
let modelTimer: ReturnType<typeof setTimeout> | undefined;
let modelGeneration = 0;
let pendingModels = false;
let disposed = false;
const draftBaseline = computed(() =>
  configurations.value.configurations.find((item) => item.id === editingId.value),
);
const sameEndpoint = () =>
  form.baseUrl.replace(/\/+$/u, "") === draftBaseline.value?.baseUrl.replace(/\/+$/u, "");
const probeBody = () => ({
  ...form,
  expectedVersion: current.value!.version,
  ...(editingId.value
    ? { configurationId: editingId.value, expectedRevision: configurations.value.revision }
    : {}),
});
const canLoadModels = computed(() => {
  if (!current.value || !form.provider.trim() || !form.chinaProcessingConfirmed) return false;
  try {
    const url = new URL(form.baseUrl);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      Boolean(form.apiKey || form.clearApiKey || sameEndpoint())
    );
  } catch {
    return false;
  }
});
function cancelModelLoad() {
  modelGeneration++;
  pendingModels = false;
  if (modelTimer !== undefined) clearTimeout(modelTimer);
  modelTimer = undefined;
}
function scheduleModels() {
  if (!canLoadModels.value || busy.value || uncertain.value || disposed || manualModel.value)
    return;
  if (modelTimer !== undefined) clearTimeout(modelTimer);
  modelTimer = setTimeout(() => {
    modelTimer = undefined;
    void loadModels();
  }, 650);
}
watch(
  () => [form.provider, form.baseUrl, form.apiKey, form.clearApiKey, form.chinaProcessingConfirmed],
  (value, before) => {
    if (busy.value) return;
    // A typed draft key must never be sent to a newly edited endpoint without
    // confirming that endpoint, even if the previous endpoint was confirmed.
    if (value[1] !== before[1] && form.chinaProcessingConfirmed)
      form.chinaProcessingConfirmed = false;
    cancelModelLoad();
    if (value.slice(0, 4).some((entry, index) => entry !== before[index])) {
      models.value = [];
      manualModel.value = false;
    }
    if (value.slice(1, 4).some((entry, index) => entry !== before[index + 1])) form.model = "";
    message.value = "";
    modelsMessage.value = "";
    modelsFailed.value = false;
    scheduleModels();
  },
  { flush: "sync" },
);
watch(manualModel, (manual) => {
  cancelModelLoad();
  if (!manual) scheduleModels();
});
onBeforeUnmount(() => {
  disposed = true;
  cancelModelLoad();
});
async function loadModels() {
  if (!canLoadModels.value || !current.value || busy.value || uncertain.value || disposed) return;
  if (modelsLoading.value) {
    pendingModels = true;
    return;
  }
  if (modelTimer !== undefined) clearTimeout(modelTimer);
  modelTimer = undefined;
  const generation = modelGeneration;
  const draft = { ...probeBody(), model: "" };
  modelsLoading.value = true;
  models.value = [];
  modelsMessage.value = "正在读取当前输入接口的模型列表，不会保存或切换配置。";
  modelsFailed.value = false;
  try {
    const result = (
      await request<{
        reachable: boolean;
        status: number;
        models?: { id: string }[];
        truncated?: boolean;
      }>("/platform/ai-provider-settings/models", { method: "POST", body: draft })
    ).data;
    if (generation !== modelGeneration || disposed) return;
    models.value = result.models ?? [];
    if (!manualModel.value && !models.value.some((model) => model.id === form.model))
      form.model = "";
    modelsFailed.value = !result.reachable || !models.value.length;
    modelsMessage.value = result.reachable
      ? models.value.length
        ? `已从当前输入的接口加载 ${models.value.length} 个模型${result.truncated ? "（仅显示前1000项）" : ""}。请选择配置要使用的模型，再测试并保存配置。`
        : "当前输入的接口未返回可选模型；可核对地址或手动填写模型 ID，尚未保存。"
      : `当前输入的接口读取模型失败（HTTP ${result.status}），不是旧配置的检查结果。请核对地址和密钥，修改后会重新加载；未保存或启用。`;
  } catch (error) {
    if (generation !== modelGeneration || disposed) return;
    modelsFailed.value = true;
    models.value = [];
    modelsMessage.value = `当前输入的模型列表请求未完成：${explain(error)}`;
  } finally {
    modelsLoading.value = false;
    // Never overlap provider requests or retry a failed endpoint in a loop.
    // Edits made during one request coalesce into just the latest draft.
    if (pendingModels && !disposed) {
      pendingModels = false;
      scheduleModels();
    }
  }
}
function inferenceTestHint(code: string | undefined) {
  const hints: Record<string, string> = {
    inference_response_truncated:
      "模型输出达到本次测试的上限，答案不完整；并非密钥保存失败。可改选适合短回答的模型后手动测试，不会自动重试。",
    inference_reasoning_only: "接口只返回思考内容，没有最终答案，尚不能确认推理通过。",
    inference_empty_response: "接口返回成功，但最终答案为空，尚不能确认推理通过。",
    inference_response_mismatch: "模型返回了最终文本，但没有按测试要求作答，不能判为通过。",
    inference_response_invalid: "接口返回结构不符合对话补全协议；请核对所选模型与 API 基础地址。",
    inference_refused: "模型拒绝作答或触发了供应商过滤，未通过测试。",
    inference_tool_call: "模型返回工具调用而非最终文本；本次测试不会执行工具。",
    inference_provider_terminated: "供应商报告推理异常或上下文限制，未得到完整答案。",
    provider_response_invalid: "接口没有返回可解析的 JSON 对话结果，请核对 API 基础地址。",
    provider_http_error: "供应商返回 HTTP 错误，请核对该模型的访问权限、额度及接口地址。",
  };
  return hints[code ?? ""] ?? "未收到符合测试要求的完整结果，请核对后再手动测试。";
}
async function testModel() {
  if (
    !current.value ||
    busy.value ||
    modelsLoading.value ||
    uncertain.value ||
    !form.chinaProcessingConfirmed ||
    !form.model
  )
    return;
  cancelModelLoad();
  busy.value = true;
  failed.value = false;
  message.value = "";
  try {
    const result = (
      await request<{
        status: number;
        elapsedMs: number;
        inferenceVerified: boolean;
        responseComplete?: boolean;
        errorCode?: string;
      }>("/platform/ai-provider-settings/test", {
        method: "POST",
        body: probeBody(),
      })
    ).data;
    failed.value = !result.inferenceVerified;
    message.value = result.inferenceVerified
      ? `当前所选模型调用测试通过（${result.elapsedMs} 毫秒），仅使用固定合成文本；可保存为独立配置，再点击使用。`
      : result.responseComplete
        ? `接口已连通，模型已返回完整文本，但没有匹配固定测试指令（HTTP ${result.status}，${result.errorCode ?? "请求失败"}）；不是空响应或密钥保存失败，尚未通过严格测试。未保存或切换。`
        : `当前所选模型调用测试未通过（HTTP ${result.status}，${result.errorCode ?? "请求失败"}）。${inferenceTestHint(result.errorCode)}未保存或切换。`;
  } catch (error) {
    failed.value = true;
    message.value = `当前输入的模型调用测试未完成：${explain(error)}`;
  } finally {
    busy.value = false;
  }
}
function explain(error: unknown) {
  return error instanceof ApiClientError
    ? `${error.userMessage} ${error.actionHint}`
    : "操作未完成，请重新读取确认当前配置。";
}
async function load() {
  if (modelsLoading.value) return;
  cancelModelLoad();
  models.value = [];
  modelsMessage.value = "";
  busy.value = true;
  message.value = "";
  try {
    current.value = (await request<Settings>("/platform/ai-provider-settings")).data;
    Object.assign(form, {
      provider: current.value.provider,
      baseUrl: current.value.baseUrl,
      model: current.value.model,
      timeoutMs: current.value.timeoutMs,
      apiKey: "",
      clearApiKey: false,
      chinaProcessingConfirmed: false,
    });
    configurations.value = (
      await request<ConfigurationList>("/platform/ai-provider-settings/configurations")
    ).data;
    if (
      !Array.isArray(configurations.value.configurations) ||
      !Number.isSafeInteger(configurations.value.revision)
    )
      throw new Error("configuration_list_invalid");
    editingId.value = "";
    configurationName.value = "";
    uncertain.value = false;
    failed.value = false;
  } catch (error) {
    message.value = explain(error);
    failed.value = true;
    uncertain.value = true;
  } finally {
    busy.value = false;
  }
}
async function save() {
  if (
    !current.value ||
    busy.value ||
    modelsLoading.value ||
    uncertain.value ||
    !form.model ||
    !configurationName.value.trim() ||
    !form.chinaProcessingConfirmed
  )
    return;
  cancelModelLoad();
  busy.value = true;
  message.value = "";
  try {
    const saved = (
      await request<ConfigurationList & { id: string }>(
        "/platform/ai-provider-settings/configurations",
        {
          method: "POST",
          body: {
            ...form,
            name: configurationName.value,
            expectedVersion: current.value.version,
            expectedRevision: configurations.value.revision,
            ...(editingId.value ? { id: editingId.value } : {}),
          },
        },
      )
    ).data;
    configurations.value = saved;
    editingId.value = saved.id;
    form.apiKey = "";
    form.clearApiKey = false;
    failed.value = false;
    message.value = "模型配置已保存，尚未切换使用。点击配置卡片的“使用此配置”才会生效。";
  } catch (error) {
    message.value = explain(error);
    failed.value = true;
    uncertain.value = !(
      error instanceof ApiClientError &&
      /^(?:ai_settings|ai_configurations)_(?:permission_denied|directory_missing|busy)$/u.test(
        error.code,
      )
    );
  } finally {
    form.apiKey = "";
    busy.value = false;
  }
}
function editConfiguration(entry?: ModelConfiguration) {
  if (busy.value || modelsLoading.value || uncertain.value) return;
  cancelModelLoad();
  models.value = [];
  modelsMessage.value = "";
  message.value = "";
  busy.value = true;
  editingId.value = entry?.id ?? "";
  configurationName.value = entry?.name ?? "";
  Object.assign(form, {
    provider: entry?.provider ?? "",
    baseUrl: entry?.baseUrl ?? "",
    model: entry?.model ?? "",
    timeoutMs: entry?.timeoutMs ?? 30000,
    apiKey: "",
    clearApiKey: false,
    chinaProcessingConfirmed: Boolean(entry),
  });
  manualModel.value = false;
  busy.value = false;
  if (entry) scheduleModels();
  void nextTick(() => configurationNameInput.value?.focus());
}
async function useConfiguration(entry: ModelConfiguration) {
  if (!current.value || busy.value || modelsLoading.value || uncertain.value || entry.active)
    return;
  cancelModelLoad();
  busy.value = true;
  message.value = "";
  try {
    const receipt = (
      await request<ConfigurationList & { current: Settings }>(
        `/platform/ai-provider-settings/configurations/${encodeURIComponent(entry.id)}/use`,
        {
          method: "POST",
          body: {
            expectedRevision: configurations.value.revision,
            expectedVersion: current.value.version,
          },
        },
      )
    ).data;
    current.value = receipt.current;
    configurations.value = receipt;
    editingId.value = entry.id;
    configurationName.value = entry.name;
    Object.assign(form, {
      provider: receipt.current.provider,
      baseUrl: receipt.current.baseUrl,
      model: receipt.current.model,
      timeoutMs: receipt.current.timeoutMs,
      apiKey: "",
      clearApiKey: false,
      chinaProcessingConfirmed: true,
    });
    models.value = [];
    modelsMessage.value = "";
    failed.value = false;
    message.value = `正在使用“${entry.name}”（${receipt.current.model}）。新任务只使用此配置，在途任务不变。`;
  } catch (error) {
    uncertain.value = true;
    failed.value = true;
    message.value = `切换结果尚未确认，请重新读取配置核对，不要重复点击。${explain(error)}`;
  } finally {
    form.apiKey = "";
    busy.value = false;
  }
}
onMounted(load);
</script>

<template>
  <section class="ai-provider-settings" :aria-busy="busy">
    <header v-if="!embedded" class="ai-toolbar">
      <div>
        <h2>AI 服务配置</h2>
        <p>管理供应商与模型，保存后按需一键切换。</p>
      </div>
      <button
        class="ai-button ai-button-quiet"
        type="button"
        :disabled="busy || modelsLoading"
        @click="load"
      >
        <AppIcon name="refresh" :size="16" />重新读取配置
      </button>
    </header>
    <section v-if="current" class="ai-current" aria-label="当前运行配置">
      <div class="ai-current-icon"><AppIcon name="settings" :size="22" /></div>
      <div class="ai-current-content">
        <p class="ai-eyebrow">当前使用的模型</p>
        <h3>{{ current.model }}</h3>
        <p>
          {{ current.provider
          }}<span class="ai-source-label">{{
            current.source === "environment" ? "环境默认" : "管理员配置"
          }}</span>
        </p>
      </div>
      <div class="ai-current-note">
        <button
          v-if="embedded"
          class="ai-button ai-button-quiet"
          type="button"
          :disabled="busy || modelsLoading"
          @click="load"
        >
          <AppIcon name="refresh" :size="16" />重新读取配置</button
        ><small>仅对新任务生效，无需重启服务。</small>
      </div>
    </section>
    <div v-if="current" class="ai-config-layout">
      <section class="ai-library ai-panel" aria-label="已保存的模型配置">
        <div class="ai-panel-heading">
          <div>
            <p class="ai-eyebrow">配置库 · {{ configurations.configurations.length }} 套</p>
            <div class="ai-library-title">
              <h3>我的模型配置</h3>
              <PlatformHelp label="模型配置切换说明"
                >选择已保存的配置，点击“使用”即可切换。</PlatformHelp
              >
            </div>
          </div>
          <button
            class="ai-button ai-button-quiet ai-add"
            type="button"
            :disabled="busy || modelsLoading || uncertain"
            @click="editConfiguration()"
          >
            <AppIcon name="plus" :size="16" />新增模型配置
          </button>
        </div>
        <div v-if="!configurations.configurations.length" class="ai-library-empty">
          <span class="ai-empty-icon"><AppIcon name="settings" :size="25" /></span>
          <h4>还没有模型配置</h4>
          <p>填写配置并保存，即可在这里一键切换。</p>
          <small>每套独立保存供应商、地址、密钥和模型。</small>
        </div>
        <ul v-else class="ai-model-configurations">
          <li
            v-for="entry in configurations.configurations"
            :key="entry.id"
            :aria-label="entry.name"
            :class="{ 'is-active': entry.active, 'is-editing': editingId === entry.id }"
          >
            <div class="ai-config-card-heading">
              <h4>{{ entry.name }}</h4>
              <span v-if="entry.active" class="ai-badge"
                ><AppIcon name="check" :size="13" />正在使用</span
              ><span v-else-if="editingId === entry.id" class="ai-editing-label">编辑中</span>
            </div>
            <dl class="ai-config-facts">
              <div>
                <dt>供应商</dt>
                <dd>{{ entry.provider }}</dd>
              </div>
              <div>
                <dt>模型</dt>
                <dd :title="entry.model">{{ entry.model }}</dd>
              </div>
            </dl>
            <p class="ai-config-address" :title="entry.baseUrl">{{ entry.baseUrl }}</p>
            <p class="ai-key-state">
              <AppIcon name="key" :size="14" />{{
                entry.keyConfigured ? "密钥已配置 · 不回显" : "无需密钥"
              }}
            </p>
            <div class="ai-card-actions">
              <button
                class="ai-button"
                :class="entry.active ? 'ai-button-active' : 'ai-button-primary'"
                type="button"
                :disabled="busy || modelsLoading || uncertain || entry.active"
                @click="useConfiguration(entry)"
              >
                <AppIcon :name="entry.active ? 'check' : 'arrow-right'" :size="16" />{{
                  entry.active ? "正在使用" : "使用此配置"
                }}</button
              ><button
                class="ai-button ai-button-quiet"
                type="button"
                :disabled="busy || modelsLoading || uncertain"
                @click="editConfiguration(entry)"
              >
                编辑配置
              </button>
            </div>
          </li>
        </ul>
        <div class="ai-library-footnote">
          <AppIcon name="shield" :size="16" />
          <p>保存不会自动启用。只有标记“正在使用”的配置会用于新任务。</p>
        </div>
      </section>
      <form class="ai-editor ai-panel" aria-label="模型配置编辑器" @submit.prevent="save">
        <fieldset class="ai-editor-fields" :disabled="busy || uncertain">
          <legend class="ai-editor-title">{{ editingId ? "编辑模型配置" : "新增模型配置" }}</legend>
          <p class="ai-editor-intro">
            {{
              editingId
                ? "编辑这套配置；保存后仍需点击“使用此配置”才会切换。"
                : "先连接供应商，再选择模型。可保存多套配置，按需切换。"
            }}
          </p>
          <section class="ai-editor-section" aria-labelledby="ai-connection-heading">
            <div class="ai-step-heading">
              <span class="ai-step-number" aria-hidden="true">01</span>
              <div>
                <h4 id="ai-connection-heading">连接与凭证</h4>
              </div>
            </div>
            <div class="ai-provider-grid">
              <label
                >配置名称<input
                  ref="configurationNameInput"
                  v-model="configurationName"
                  required
                  maxlength="160"
                  placeholder="例如：日常分析、备用模型"
              /></label>
              <label
                >供应商名称<input
                  v-model="form.provider"
                  required
                  maxlength="80"
                  placeholder="填写实际供应商名称"
              /></label>
              <label class="ai-provider-wide"
                >API 基础地址<input
                  v-model="form.baseUrl"
                  required
                  type="url"
                  maxlength="500"
                  placeholder="填写供应商提供的 OpenAI 兼容 API 基础地址"
                /><small
                  >填写基础地址，不要附加 /chat/completions。公网接口须使用 HTTPS。</small
                ></label
              >
              <label class="ai-provider-wide"
                >API 密钥<input
                  v-model="form.apiKey"
                  aria-label="API 密钥"
                  type="password"
                  autocomplete="new-password"
                  maxlength="4096"
                  :disabled="form.clearApiKey"
                  :placeholder="editingId ? '留空保留本配置密钥' : '填写本配置密钥'"
                /><small>{{
                  editingId
                    ? "留空仅保留本配置的密钥；更换接口地址须重新填写。"
                    : "密钥仅加密保存到后台，不会显示在配置卡片中。"
                }}</small></label
              >
            </div>
            <label class="ai-provider-check ai-key-option"
              ><input
                v-model="form.clearApiKey"
                type="checkbox"
                @change="form.apiKey = ''"
              />此接口无需密钥，清除已有密钥</label
            >
            <div class="ai-consent">
              <AppIcon name="shield" :size="18" /><label class="ai-provider-check"
                ><input
                  v-model="form.chinaProcessingConfirmed"
                  type="checkbox"
                  required
                />我已确认该服务在中国境内处理业务数据，并有权使用该服务。</label
              >
            </div>
            <p class="ai-consent-hint">
              确认后自动加载模型。更换接口地址需要重新确认，不会替你勾选。
            </p>
          </section>
          <section class="ai-editor-section" aria-labelledby="ai-model-heading">
            <div class="ai-step-heading">
              <span class="ai-step-number" aria-hidden="true">02</span>
              <div>
                <h4 id="ai-model-heading">选择与测试模型</h4>
              </div>
            </div>
            <div class="ai-model-control">
              <label
                >要使用的模型<select
                  v-if="!manualModel"
                  v-model="form.model"
                  aria-label="模型 ID"
                  :disabled="modelsLoading"
                  required
                >
                  <option disabled value="">
                    {{ modelsLoading ? "正在加载当前接口的模型…" : "请选择要使用的模型" }}
                  </option>
                  <option
                    v-if="
                      form.model &&
                      !sameEndpoint() &&
                      !models.some((model) => model.id === form.model)
                    "
                    disabled
                    :value="form.model"
                  >
                    请先加载并选择要使用的模型
                  </option>
                  <option
                    v-if="
                      sameEndpoint() &&
                      draftBaseline?.model &&
                      !models.some((model) => model.id === draftBaseline!.model)
                    "
                    :value="draftBaseline!.model"
                  >
                    {{ draftBaseline?.model }}（已保存的模型，列表尚未加载）
                  </option>
                  <option v-for="model in models" :key="model.id" :value="model.id">
                    {{ model.id }}
                  </option></select
                ><input
                  v-else
                  v-model="form.model"
                  aria-label="模型 ID"
                  required
                  maxlength="160"
                  placeholder="填写供应商提供的模型 ID" /></label
              ><button
                class="ai-button ai-button-quiet"
                type="button"
                :disabled="!canLoadModels || modelsLoading"
                @click="loadModels"
              >
                <AppIcon name="refresh" :size="16" />{{
                  modelsLoading ? "正在加载模型" : "重新加载当前接口模型"
                }}
              </button>
            </div>
            <label class="ai-provider-check ai-manual-option"
              ><input v-model="manualModel" type="checkbox" />手动填写模型 ID</label
            >
            <p
              v-if="modelsMessage"
              class="ai-feedback"
              :class="{ 'ai-feedback-error': modelsFailed }"
              :role="modelsFailed ? 'alert' : 'status'"
              :aria-busy="modelsLoading"
            >
              {{ modelsMessage }}
            </p>
            <div class="ai-test-row">
              <button
                class="ai-button"
                type="button"
                :disabled="!form.chinaProcessingConfirmed || !form.model || modelsLoading"
                @click="testModel"
              >
                测试所选模型<AppIcon name="arrow-right" :size="16" /></button
              ><small>仅发送固定测试文本，不发送商品或客户数据；测试不会保存或切换配置。</small>
            </div>
          </section>
          <details class="ai-advanced">
            <summary>高级设置<span>请求超时</span></summary>
            <label
              >请求超时（毫秒）<input
                v-model.number="form.timeoutMs"
                type="number"
                min="1000"
                max="300000"
                step="1000"
                required
              /><small>不会调整并发或重试次数，仍受原任务租约上限约束。</small></label
            >
          </details>
          <div class="ai-save-area">
            <div class="ai-save-intro">
              <span class="ai-step-number" aria-hidden="true">03</span>
              <div>
                <h4>保存这套配置</h4>
                <p>保存到配置库，不会自动切换当前服务。</p>
              </div>
            </div>
            <p v-if="uncertain" class="ai-feedback ai-feedback-error">
              保存结果尚未确认或版本冲突：请点击“重新读取配置”核对后再编辑，不要反复提交。
            </p>
            <p
              v-if="message"
              class="ai-feedback"
              :class="{ 'ai-feedback-error': failed }"
              :role="failed ? 'alert' : 'status'"
            >
              {{ message }}
            </p>
            <div class="ai-save-actions">
              <small><AppIcon name="shield" :size="15" />保存后，在配置库点击“使用此配置”。</small
              ><button
                class="ai-button ai-button-primary ai-save-button"
                type="submit"
                :disabled="
                  !form.chinaProcessingConfirmed ||
                  !form.model ||
                  !configurationName.trim() ||
                  modelsLoading
                "
              >
                保存模型配置<AppIcon name="check" :size="16" />
              </button>
            </div>
          </div>
        </fieldset>
      </form>
    </div>
    <div v-else class="ai-panel ai-initial-state">
      <button
        v-if="embedded"
        class="ai-button ai-button-quiet"
        type="button"
        :disabled="busy || modelsLoading"
        @click="load"
      >
        重新读取配置
      </button>
      <p v-if="message" class="ai-feedback ai-feedback-error" role="alert">{{ message }}</p>
      <p v-else role="status">正在读取模型配置…</p>
    </div>
  </section>
</template>
<style scoped>
.ai-provider-settings {
  width: 100%;
  min-width: 0;
  color: var(--so-text, #253044);
  font-size: 14px;
  line-height: 1.55;
}
.ai-provider-settings *,
.ai-provider-settings *::before,
.ai-provider-settings *::after {
  box-sizing: border-box;
}
.ai-provider-settings :is(h2, h3, h4, p, dl, dd) {
  margin: 0;
}
.ai-provider-settings :is(h2, h3, h4) {
  text-wrap: balance;
}
.ai-provider-settings p {
  overflow-wrap: anywhere;
  text-wrap: pretty;
}
.ai-provider-settings small {
  color: var(--so-text-muted, #536378);
  font-size: 12px;
  line-height: 1.6;
  font-weight: 400;
}
.ai-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
  flex-wrap: wrap;
}
.ai-toolbar-caption {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--so-text-muted, #536378);
  font-size: 12px;
}
.ai-current {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 24px;
  background: var(--so-panel, #fff);
  border: 1px solid var(--so-border, #dce2ea);
  border-inline-start: 3px solid var(--so-primary, #2468d4);
  border-radius: 10px;
  margin-bottom: 24px;
  min-width: 0;
}
.ai-current-icon,
.ai-empty-icon {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 44px;
  height: 44px;
  border-radius: 10px;
  background: var(--so-panel-soft, #f1f4f8);
  color: var(--so-primary, #2468d4);
}
.ai-current-content {
  min-width: 0;
  flex: 1;
}
.ai-current-content h3 {
  font-size: 22px;
  font-weight: 650;
  line-height: 1.35;
  margin: 4px 0 8px;
  overflow-wrap: anywhere;
}
.ai-eyebrow {
  font-size: 12px;
  color: var(--so-text-muted, #536378);
  font-weight: 500;
}
.ai-current-content > p:last-child {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  font-size: 13px;
}
.ai-source-label {
  border-inline-start: 1px solid var(--so-border, #dce2ea);
  padding-inline-start: 12px;
  color: var(--so-text-muted, #536378);
  font-size: 12px;
}
.ai-current-note {
  flex: 0 0 225px;
  border-inline-start: 1px solid var(--so-border, #dce2ea);
  padding-inline-start: 24px;
  display: grid;
  gap: 4px;
  font-size: 13px;
}
.ai-config-layout {
  display: grid;
  grid-template-columns: minmax(255px, 0.75fr) minmax(0, 1.65fr);
  gap: 24px;
  align-items: start;
}
.ai-panel {
  min-width: 0;
  background: var(--so-panel, #fff);
  border: 1px solid var(--so-border, #dce2ea);
  border-radius: 10px;
}
.ai-library {
  padding: 22px;
}
.ai-panel-heading {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  justify-content: space-between;
}
.ai-panel-heading h3 {
  font-size: 17px;
  font-weight: 650;
  margin-top: 4px;
}
.ai-library-description {
  color: var(--so-text-muted, #536378);
  font-size: 12px;
  margin-top: 12px !important;
}
.ai-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 42px;
  padding: 9px 14px;
  border: 1px solid var(--so-border, #dce2ea);
  border-radius: 6px;
  background: var(--so-panel, #fff);
  color: var(--so-text, #253044);
  font: inherit;
  font-size: 13px;
  font-weight: 550;
  line-height: 1.4;
  cursor: pointer;
  max-width: 100%;
  white-space: normal;
  text-align: center;
}
.ai-button svg {
  flex: 0 0 auto;
}
.ai-button:hover:not(:disabled) {
  background: var(--so-panel-soft, #f1f4f8);
  border-color: var(--so-text-muted, #536378);
}
.ai-button.ai-button-primary {
  background: var(--so-primary, #2468d4);
  border-color: var(--so-primary, #2468d4);
  color: var(--so-on-primary, #fff);
}
.ai-button.ai-button-primary:hover:not(:disabled) {
  background: var(--so-primary-strong, #1856b5);
  border-color: var(--so-primary-strong, #1856b5);
}
.ai-button-quiet {
  background: transparent;
}
.ai-button.ai-button-active {
  background: var(--so-panel-soft, #f1f4f8);
  border-color: var(--so-border, #dce2ea);
  color: var(--so-text-muted, #536378);
  opacity: 1;
}
.ai-button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}
.ai-button:focus-visible,
.ai-provider-settings :is(input, select, summary):focus-visible {
  outline: 2px solid var(--so-focus, var(--so-primary, #2468d4));
  outline-offset: 3px;
}
.ai-model-configurations {
  list-style: none;
  padding: 0;
  margin: 20px 0 0;
  display: grid;
  gap: 14px;
}
.ai-model-configurations > li {
  min-width: 0;
  border: 1px solid var(--so-border, #dce2ea);
  border-radius: 8px;
  padding: 18px;
}
.ai-model-configurations > li.is-active {
  border-color: var(--so-primary, #2468d4);
}
.ai-model-configurations > li.is-editing:not(.is-active) {
  border-style: dashed;
}
.ai-config-card-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.ai-config-card-heading h4 {
  font-size: 15px;
  font-weight: 650;
  overflow-wrap: anywhere;
  min-width: 0;
}
.ai-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--so-primary, #2468d4);
  background: var(--so-panel-soft, #f1f4f8);
  padding: 3px 7px;
  border-radius: 4px;
  font-size: 11px;
  flex-shrink: 0;
  font-weight: 600;
}
.ai-editing-label {
  font-size: 11px;
  color: var(--so-text-muted, #536378);
}
.ai-config-facts {
  display: grid;
  gap: 8px;
  margin-top: 18px !important;
  font-size: 12px;
}
.ai-config-facts > div {
  display: grid;
  grid-template-columns: 44px minmax(0, 1fr);
  gap: 8px;
}
.ai-config-facts dt {
  color: var(--so-text-muted, #536378);
}
.ai-config-facts dd {
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}
.ai-config-address {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
  margin-top: 16px !important;
  padding-top: 12px;
  border-top: 1px solid var(--so-border, #dce2ea);
  font-size: 11px;
  color: var(--so-text-muted, #536378);
  overflow-wrap: anywhere;
}
.ai-key-state {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--so-text-muted, #536378);
  margin-top: 9px !important;
}
.ai-card-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 18px;
}
.ai-card-actions > .ai-button:first-child {
  flex: 1;
}
.ai-card-actions > .ai-button {
  font-size: 12px;
  padding-inline: 10px;
}
.ai-library-empty {
  display: flex;
  align-items: center;
  flex-direction: column;
  gap: 12px;
  text-align: center;
  padding: 36px 4px;
}
.ai-empty-icon {
  width: 52px;
  height: 52px;
  border-radius: 12px;
  margin-bottom: 4px;
}
.ai-library-empty h4 {
  font-size: 15px;
}
.ai-library-empty p {
  font-size: 12px;
  color: var(--so-text-muted, #536378);
}
.ai-library-footnote {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  border-top: 1px solid var(--so-border, #dce2ea);
  padding-top: 18px;
  margin-top: 22px;
  color: var(--so-text-muted, #536378);
  font-size: 11px;
}
.ai-library-footnote svg {
  flex: 0 0 auto;
  margin-top: 2px;
}
.ai-editor {
  padding: 26px;
}
.ai-editor-fields {
  min-width: 0;
  border: 0;
  margin: 0;
  padding: 0;
}
.ai-editor-title {
  display: block;
  padding: 0;
  font-size: 18px;
  font-weight: 650;
  line-height: 1.5;
  max-width: 100%;
}
.ai-editor-intro {
  font-size: 12px;
  color: var(--so-text-muted, #536378);
  margin: 6px 0 24px !important;
}
.ai-editor-section + .ai-editor-section {
  border-top: 1px solid var(--so-border, #dce2ea);
  margin-top: 24px;
  padding-top: 24px;
}
.ai-step-heading,
.ai-save-intro {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 20px;
}
.ai-step-number {
  display: inline-grid;
  place-items: center;
  flex: 0 0 28px;
  width: 28px;
  height: 28px;
  border: 1px solid var(--so-border, #dce2ea);
  border-radius: 6px;
  color: var(--so-primary, #2468d4);
  font-size: 11px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}
.ai-step-heading h4,
.ai-save-intro h4 {
  font-size: 14px;
  font-weight: 650;
  line-height: 1.5;
}
.ai-step-heading p,
.ai-save-intro p {
  font-size: 12px;
  color: var(--so-text-muted, #536378);
  margin-top: 3px;
}
.ai-provider-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 18px 20px;
}
.ai-provider-wide {
  grid-column: 1/-1;
}
.ai-provider-settings label:not(.ai-provider-check) {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12px;
  font-weight: 600;
  min-width: 0;
}
.ai-provider-settings :is(select, input:not([type="checkbox"])) {
  width: 100%;
  min-width: 0;
  min-height: 44px;
  padding: 10px 12px;
  background: var(--so-panel, #fff);
  color: var(--so-text, #253044);
  border: 1px solid var(--so-border, #dce2ea);
  border-radius: 6px;
  font: inherit;
  font-size: 13px;
  font-weight: 400;
  line-height: 1.5;
}
.ai-provider-settings :is(select, input):disabled {
  background: var(--so-panel-soft, #f1f4f8);
  color: var(--so-text-muted, #536378);
}
.ai-provider-check {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  font-size: 12px;
  font-weight: 400;
  line-height: 1.6;
  min-width: 0;
  min-height: 32px;
}
#app .ai-provider-check input[type="checkbox"],
.ai-provider-check input[type="checkbox"] {
  width: 17px;
  height: 17px;
  min-width: 17px;
  min-height: 17px;
  max-width: 17px;
  max-height: 17px;
  padding: 0;
  margin: 1px 0 0;
  flex: 0 0 17px;
  accent-color: var(--so-primary, #2468d4);
}
.ai-key-option {
  margin-top: 12px;
}
.ai-consent {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 14px;
  background: var(--so-panel-soft, #f1f4f8);
  border-radius: 6px;
  margin-top: 16px;
}
.ai-consent > svg {
  flex: 0 0 auto;
  color: var(--so-primary, #2468d4);
  margin-top: 1px;
}
.ai-consent .ai-provider-check {
  margin: 0;
  min-height: 0;
}
.ai-consent-hint {
  color: var(--so-text-muted, #536378);
  font-size: 11px;
  margin-top: 8px !important;
}
.ai-model-control {
  display: flex;
  align-items: flex-end;
  gap: 12px;
  flex-wrap: wrap;
}
.ai-model-control > label {
  flex: 1;
  min-width: 180px !important;
}
.ai-model-control > .ai-button {
  min-height: 44px;
  font-size: 12px;
}
.ai-manual-option {
  margin-top: 12px;
}
.ai-test-row {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-top: 16px;
}
.ai-test-row > .ai-button {
  flex: 0 0 auto;
}
.ai-advanced {
  border: 1px solid var(--so-border, #dce2ea);
  border-radius: 6px;
  margin-top: 24px;
  padding: 12px 14px;
}
.ai-advanced summary {
  cursor: pointer;
  font-size: 12px;
  font-weight: 600;
  min-height: 24px;
}
.ai-advanced summary span {
  float: right;
  font-weight: 400;
  color: var(--so-text-muted, #536378);
}
.ai-advanced > label {
  margin-top: 16px;
}
.ai-save-area {
  border-top: 1px solid var(--so-border, #dce2ea);
  padding-top: 22px;
  margin-top: 24px;
}
.ai-save-intro {
  margin-bottom: 16px;
}
.ai-save-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.ai-save-actions > small {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  max-width: 260px;
}
.ai-save-actions > small > svg {
  flex: 0 0 auto;
  margin-top: 2px;
}
.ai-save-button {
  min-width: 142px;
}
.ai-feedback {
  font-size: 12px;
  line-height: 1.65;
  padding: 12px 14px;
  border: 1px solid var(--so-border, #dce2ea);
  border-radius: 6px;
  background: var(--so-panel-soft, #f1f4f8);
  margin: 12px 0 !important;
  overflow-wrap: anywhere;
}
.ai-feedback-error {
  border-inline-start: 3px solid var(--so-danger, #b42318);
  color: var(--so-text, #253044);
}
.ai-initial-state {
  padding: 24px;
}
@media (max-width: 1100px) {
  .ai-config-layout {
    grid-template-columns: minmax(0, 1fr);
  }
  .ai-model-configurations {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .ai-current-note {
    flex-basis: 190px;
    padding-inline-start: 18px;
  }
  .ai-library-empty {
    padding: 22px 16px;
  }
  .ai-library-footnote {
    margin-top: 18px;
  }
}
@media (max-width: 640px) {
  .ai-toolbar {
    gap: 10px;
  }
  .ai-toolbar-caption {
    font-size: 11px;
  }
  .ai-current {
    padding: 18px;
    gap: 12px;
    align-items: flex-start;
    flex-wrap: wrap;
    margin-bottom: 16px;
  }
  .ai-current-content h3 {
    font-size: 18px;
  }
  .ai-current-note {
    flex-basis: 100%;
    border-inline-start: 0;
    border-top: 1px solid var(--so-border, #dce2ea);
    padding: 12px 0 0;
  }
  .ai-current-icon {
    width: 36px;
    height: 36px;
    border-radius: 8px;
  }
  .ai-config-layout {
    gap: 16px;
  }
  .ai-library,
  .ai-editor {
    padding: 18px;
  }
  .ai-model-configurations,
  .ai-provider-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .ai-model-control {
    align-items: stretch;
  }
  .ai-model-control > label {
    min-width: 0 !important;
    flex-basis: 100%;
  }
  .ai-model-control > .ai-button {
    width: 100%;
  }
  .ai-test-row {
    align-items: stretch;
    flex-direction: column;
    gap: 10px;
  }
  .ai-save-actions {
    flex-direction: column;
    align-items: stretch;
  }
  .ai-save-actions > small {
    max-width: none;
  }
  .ai-save-button {
    width: 100%;
  }
  .ai-editor-title {
    font-size: 17px;
  }
  .ai-consent {
    gap: 8px;
    padding: 12px;
  }
  .ai-consent > svg {
    display: none;
  }
  .ai-toolbar > .ai-button {
    min-height: 40px;
  }
  .ai-panel-heading {
    gap: 8px;
  }
  .ai-panel-heading h3 {
    font-size: 16px;
  }
  .ai-add {
    font-size: 12px;
    padding-inline: 10px;
  }
}
</style>
