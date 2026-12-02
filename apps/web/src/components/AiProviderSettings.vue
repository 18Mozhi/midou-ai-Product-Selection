<script setup lang="ts">
import { onMounted, reactive, ref, watch } from "vue";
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
watch(
  () => [form.provider, form.baseUrl, form.apiKey, form.clearApiKey],
  () => {
    models.value = [];
    manualModel.value = false;
  },
);
async function refreshHistory() {
  try {
    history.value = (await request<Settings[]>("/platform/ai-provider-settings/history")).data;
    historyError.value = "";
  } catch {
    historyError.value = "历史读取失败，可重新读取；不影响已经确认的保存回执。";
  }
}
async function probe(operation: "models" | "test") {
  if (!current.value || busy.value || uncertain.value || !form.chinaProcessingConfirmed) return;
  busy.value = true;
  failed.value = false;
  message.value = "";
  try {
    const result = (
      await request<{
        reachable: boolean;
        status: number;
        elapsedMs: number;
        models?: { id: string }[];
        truncated?: boolean;
        inferenceVerified: boolean;
        errorCode?: string;
      }>(`/platform/ai-provider-settings/${operation}`, {
        method: "POST",
        body: { ...form, expectedVersion: current.value.version },
      })
    ).data;
    if (operation === "models") {
      models.value = result.models ?? [];
      manualModel.value = false;
      if (models.value.length && !models.value.some((m) => m.id === form.model)) form.model = "";
      failed.value = !result.reachable || !models.value.length;
      message.value =
        result.reachable && !models.value.length
          ? "接口可达，但未返回可选择模型；可手动填写模型 ID，尚未验证推理或保存配置。"
          : result.reachable
            ? `已读取 ${models.value.length} 个模型${result.truncated ? "（仅显示前1000项）" : ""}，请选择；尚未保存或验证推理。`
            : `模型列表读取失败（HTTP ${result.status}），未保存配置。`;
    } else {
      failed.value = !result.inferenceVerified;
      message.value = result.inferenceVerified
        ? `实际模型调用测试通过（${result.elapsedMs} 毫秒），使用固定合成测试文本；尚未保存当前编辑。`
        : `模型调用测试未通过（HTTP ${result.status}，${result.errorCode ?? "请求失败"}），未保存配置。`;
    }
  } catch (error) {
    failed.value = true;
    message.value = explain(error);
  } finally {
    busy.value = false;
  }
}
async function restoreHistory() {
  if (
    !current.value ||
    busy.value ||
    uncertain.value ||
    !selectedHistory.value ||
    !form.chinaProcessingConfirmed
  )
    return;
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
  if (!current.value || busy.value || uncertain.value) return;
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
async function check() {
  busy.value = true;
  message.value = "";
  try {
    const result = (
      await request<{ reachable: boolean; modelListed: boolean; status: number }>(
        "/platform/ai-provider-settings/check",
        { method: "POST", body: {} },
      )
    ).data;
    failed.value = !result.reachable || !result.modelListed;
    message.value = result.reachable
      ? result.modelListed
        ? "接口可达，模型列表包含当前模型。尚未验证推理与真实业务任务。"
        : "接口可达，但模型列表未包含当前模型；请核对模型 ID。"
      : `接口检查未通过（HTTP ${result.status}），未验证推理。`;
  } catch (error) {
    failed.value = true;
    message.value = explain(error);
  } finally {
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
      <button type="button" :disabled="busy" @click="load">重新读取配置</button>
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
            >模型 ID<select
              v-if="models.length && !manualModel"
              v-model="form.model"
              aria-label="模型 ID"
              required
            >
              <option disabled value="">请选择供应商返回的模型</option>
              <option v-for="model in models" :key="model.id" :value="model.id">
                {{ model.id }}
              </option></select
            ><input
              v-else
              v-model="form.model"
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
              placeholder="填写包含 /v1 的实际接口地址"
            /><small
              >不要填写 /chat/completions；公网地址必须使用 HTTPS，禁止本机和云元数据地址。</small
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
          <button type="button" :disabled="!form.chinaProcessingConfirmed" @click="probe('models')">
            获取供应商模型列表
          </button>
          <button
            type="button"
            :disabled="!form.chinaProcessingConfirmed || !form.model"
            @click="probe('test')"
          >
            测试当前供应商与模型
          </button>
          <button type="submit" :disabled="!form.chinaProcessingConfirmed">保存并启用</button>
        </div>
        <label v-if="models.length" class="ai-provider-check"
          ><input v-model="manualModel" type="checkbox" />手动填写模型 ID</label
        >
        <small
          >获取模型和调用测试使用当前编辑内容，不会保存或切换运行配置。测试只发送固定合成文本，不发送商品或客户数据。</small
        >
      </fieldset>
      <button type="button" :disabled="busy || uncertain" @click="check">
        检查已保存接口与模型列表
      </button>
      <small>检查只读取已保存配置的模型列表，不发送商品或客户数据，不代表推理成功。</small>
    </form>
    <details v-if="current" class="ai-provider-history">
      <summary>配置历史与切换（{{ history.length }} 条）</summary>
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
        历史密钥只在后端加密保存，不回显。切换会新增版本，不覆盖旧记录；需先确认上方数据处理范围。
      </p>
      <button
        type="button"
        :disabled="busy || uncertain || !selectedHistory || !form.chinaProcessingConfirmed"
        @click="restoreHistory"
      >
        切换到此历史配置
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
