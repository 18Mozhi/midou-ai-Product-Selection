<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { ApiClientError, createApiClient } from "../api-client";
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
const current = ref<Settings | null>(null),
  busy = ref(false),
  message = ref(""),
  failed = ref(false),
  uncertain = ref(false),
  history = ref<Settings[]>([]),
  historyError = ref(""),
  selectedHistory = ref(""),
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
const sameEndpoint = () =>
  form.baseUrl.replace(/\/+$/u, "") === current.value?.baseUrl.replace(/\/+$/u, "");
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
  const draft = { ...form, model: "", expectedVersion: current.value.version };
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
        ? `已从当前输入的接口加载 ${models.value.length} 个模型${result.truncated ? "（仅显示前1000项）" : ""}。请选择要使用的一个模型，再测试并保存。`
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
async function refreshHistory() {
  try {
    history.value = (await request<Settings[]>("/platform/ai-provider-settings/history")).data;
    historyError.value = "";
  } catch {
    historyError.value = "历史读取失败，可重新读取；不影响已经确认的保存回执。";
  }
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
        errorCode?: string;
      }>("/platform/ai-provider-settings/test", {
        method: "POST",
        body: { ...form, expectedVersion: current.value.version },
      })
    ).data;
    failed.value = !result.inferenceVerified;
    message.value = result.inferenceVerified
      ? `当前所选模型调用测试通过（${result.elapsedMs} 毫秒），仅使用固定合成文本；请保存后才用于后续任务。`
      : `当前所选模型调用测试未通过（HTTP ${result.status}，${result.errorCode ?? "请求失败"}），未保存或切换。`;
  } catch (error) {
    failed.value = true;
    message.value = `当前输入的模型调用测试未完成：${explain(error)}`;
  } finally {
    busy.value = false;
  }
}
async function restoreHistory() {
  if (
    !current.value ||
    busy.value ||
    modelsLoading.value ||
    uncertain.value ||
    !selectedHistory.value ||
    !form.chinaProcessingConfirmed
  )
    return;
  cancelModelLoad();
  models.value = [];
  modelsMessage.value = "";
  busy.value = true;
  message.value = "";
  try {
    const saved = (
      await request<Settings>("/platform/ai-provider-settings/restore", {
        method: "POST",
        body: {
          version: Number(selectedHistory.value),
          expectedVersion: current.value.version,
          chinaProcessingConfirmed: true,
        },
      })
    ).data;
    current.value = saved;
    Object.assign(form, {
      provider: saved.provider,
      baseUrl: saved.baseUrl,
      model: saved.model,
      timeoutMs: saved.timeoutMs,
      apiKey: "",
      clearApiKey: false,
      chinaProcessingConfirmed: false,
    });
    await refreshHistory();
    failed.value = false;
    selectedHistory.value = "";
    message.value = "已切换到历史供应商与模型，并创建新的配置版本；旧记录保留，未重放历史任务。";
  } catch (error) {
    failed.value = true;
    uncertain.value = true;
    message.value = explain(error);
  } finally {
    form.apiKey = "";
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
    uncertain.value = false;
    failed.value = false;
    await refreshHistory();
  } catch (error) {
    message.value = explain(error);
    failed.value = true;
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
    !form.chinaProcessingConfirmed
  )
    return;
  cancelModelLoad();
  busy.value = true;
  message.value = "";
  try {
    current.value = (
      await request<Settings>("/platform/ai-provider-settings", {
        method: "PUT",
        body: { ...form, expectedVersion: current.value.version },
      })
    ).data;
    await refreshHistory();
    form.apiKey = "";
    form.clearApiKey = false;
    form.chinaProcessingConfirmed = false;
    failed.value = false;
    message.value =
      "已保存并启用。后续 AI 任务使用此配置，正在运行的任务保持原配置；未自动重试历史任务。";
  } catch (error) {
    message.value = explain(error);
    failed.value = true;
    uncertain.value = true;
  } finally {
    form.apiKey = "";
    busy.value = false;
  }
}
onMounted(load);
</script>

<template>
  <section class="ai-provider-settings" :aria-busy="busy">
    <header>
      <div v-if="!embedded">
        <h2>AI 服务配置</h2>
        <p>更换供应商、接口和模型。仅支持 OpenAI 兼容接口，不会启动或管理模型服务。</p>
      </div>
      <button type="button" :disabled="busy || modelsLoading" @click="load">重新读取配置</button>
    </header>
    <p v-if="current">
      当前：{{ current.provider }} · {{ current.model }} ·
      {{ current.source === "environment" ? "环境配置" : "管理员配置" }} v{{ current.version }} ·
      密钥{{ current.keyConfigured ? "已配置（不回显）" : "未配置" }}
    </p>
    <form v-if="current" @submit.prevent="save">
      <fieldset :disabled="busy || uncertain">
        <legend>供应商与模型</legend>
        <div class="ai-provider-grid">
          <label
            >供应商名称<input
              v-model="form.provider"
              required
              maxlength="80"
              placeholder="填写实际供应商名称"
          /></label>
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
                  sameEndpoint() &&
                  current.model &&
                  !models.some((model) => model.id === current!.model)
                "
                :value="current.model"
              >
                {{ current.model }}（当前已使用，列表尚未加载）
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
              placeholder="填写供应商提供的模型 ID"
          /></label>
          <label class="ai-provider-wide"
            >API 基础地址<input
              v-model="form.baseUrl"
              required
              type="url"
              maxlength="500"
              placeholder="填写供应商提供的 OpenAI 兼容 API 基础地址"
            /><small
              >不要填写 /chat/completions；公网地址必须使用
              HTTPS，禁止本机和云元数据地址。更换地址后请重新确认下方处理范围。</small
            ></label
          >
          <label
            >API 密钥<input
              v-model="form.apiKey"
              aria-label="API 密钥"
              type="password"
              autocomplete="new-password"
              maxlength="4096"
              :disabled="form.clearApiKey"
              placeholder="留空保留现有密钥"
            /><small>更换接口地址必须重新填写密钥，或明确选择无需密钥。</small></label
          >
          <label
            >请求超时（毫秒）<input
              v-model.number="form.timeoutMs"
              type="number"
              min="1000"
              max="300000"
              step="1000"
              required
            /><small>不会修改并发或重试次数；仍受各任务原有租约上限约束。</small></label
          >
        </div>
        <label class="ai-provider-check"
          ><input
            v-model="form.clearApiKey"
            type="checkbox"
            @change="form.apiKey = ''"
          />此接口无需密钥，清除已有密钥</label
        >
        <label class="ai-provider-check"
          ><input
            v-model="form.chinaProcessingConfirmed"
            type="checkbox"
            required
          />我已确认该服务在中国境内处理业务数据，并有权使用该服务。</label
        >
        <div class="ai-provider-actions">
          <button type="button" :disabled="!canLoadModels || modelsLoading" @click="loadModels">
            {{ modelsLoading ? "正在加载模型" : "重新加载当前接口模型" }}
          </button>
          <button
            type="button"
            :disabled="!form.chinaProcessingConfirmed || !form.model || modelsLoading"
            @click="testModel"
          >
            测试所选模型
          </button>
          <button
            type="submit"
            :disabled="!form.chinaProcessingConfirmed || !form.model || modelsLoading"
          >
            保存并使用所选模型
          </button>
        </div>
        <p
          :role="modelsFailed ? 'alert' : 'status'"
          :aria-busy="modelsLoading"
          v-if="modelsMessage"
        >
          {{ modelsMessage }}
        </p>
        <label class="ai-provider-check"
          ><input v-model="manualModel" type="checkbox" />手动填写模型 ID</label
        >
        <small
          >填写地址和密钥（或明确无需密钥），确认处理范围后自动加载模型。一次只选择一个当前使用的模型；只有点击“保存并使用所选模型”才会启用。测试不保存配置，只发送固定合成文本。</small
        >
      </fieldset>
    </form>
    <details v-if="current" class="ai-provider-history">
      <summary>配置变更记录（{{ history.length }} 条）</summary>
      <p v-if="historyError" role="alert">{{ historyError }}</p>
      <label
        >历史配置<select
          v-model="selectedHistory"
          aria-label="历史配置"
          :disabled="busy || uncertain"
        >
          <option value="">选择要切换的历史版本</option>
          <option
            v-for="entry in history"
            :key="entry.version"
            :value="String(entry.version)"
            :disabled="entry.version === current.version"
          >
            v{{ entry.version }} · {{ entry.provider }} · {{ entry.model }} ·
            {{ entry.updatedAt ?? "初始环境配置" }}
          </option>
        </select></label
      >
      <p>
        日常选择模型请使用上方下拉框；这里仅用于查看记录或高级恢复旧版本。密钥仅后端加密保存，不回显；恢复会新增版本，不覆盖旧记录。
      </p>
      <button
        type="button"
        :disabled="
          busy || modelsLoading || uncertain || !selectedHistory || !form.chinaProcessingConfirmed
        "
        @click="restoreHistory"
      >
        高级：恢复此旧版本
      </button>
    </details>
    <p v-if="uncertain">
      保存结果尚未确认或版本冲突：请点击“重新读取配置”核对后再编辑，不要反复提交。
    </p>
    <p v-if="message" :role="failed ? 'alert' : 'status'">{{ message }}</p>
  </section>
</template>

<style scoped>
.ai-provider-settings {
  padding: 20px;
  border: 1px solid var(--so-border, #dce2ea);
  border-radius: 12px;
  background: var(--so-panel, #fff);
  color: var(--so-text, #253044);
}
header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  flex-wrap: wrap;
}
h2 {
  margin: 0 0 8px;
  font-size: 20px;
}
p {
  line-height: 1.6;
  overflow-wrap: anywhere;
}
fieldset {
  border: 1px solid var(--so-border, #dce2ea);
  border-radius: 8px;
  margin: 18px 0;
  padding: 16px;
  min-width: 0;
}
.ai-provider-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 18px;
}
label {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-weight: 600;
}
select,
input:not([type="checkbox"]) {
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
  padding: 10px;
  min-height: 44px;
  background: var(--so-panel-soft, #fff);
  color: inherit;
  border: 1px solid var(--so-border, #aab7c6);
  border-radius: 6px;
  font: inherit;
}
.ai-provider-wide {
  grid-column: 1 / -1;
}
small {
  display: block;
  font-weight: 400;
  line-height: 1.6;
  color: var(--so-text-muted, #536378);
}
.ai-provider-check {
  flex-direction: row;
  align-items: flex-start;
  margin: 18px 0;
  font-weight: 400;
}
/* Keep native checkboxes compact even inside the shared admin input theme. */
#app .ai-provider-check input[type="checkbox"],
.ai-provider-check input[type="checkbox"] {
  width: 18px;
  height: 18px;
  min-width: 18px;
  min-height: 18px;
  max-width: 18px;
  max-height: 18px;
  padding: 0;
  margin: 3px 0 0;
  flex: 0 0 18px;
  accent-color: var(--so-primary, #1e40af);
}
.ai-provider-check {
  min-height: 44px;
}
button {
  min-height: 44px;
  padding: 8px 14px;
  border: 1px solid var(--so-border, #aab7c6);
  border-radius: 6px;
  background: var(--so-panel-soft, #f4f7fb);
  color: inherit;
  cursor: pointer;
}
select:focus-visible,
input:focus-visible,
button:focus-visible {
  outline: 2px solid var(--so-primary, #1e40af);
  outline-offset: 2px;
}
.ai-provider-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 12px;
}
.ai-provider-history {
  margin-top: 20px;
}
.ai-provider-history summary {
  cursor: pointer;
  min-height: 44px;
}
button:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}
@media (max-width: 640px) {
  .ai-provider-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  .ai-provider-settings {
    padding: 14px;
  }
}
</style>
