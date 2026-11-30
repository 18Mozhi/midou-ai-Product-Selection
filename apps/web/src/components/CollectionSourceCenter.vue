<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, onDeactivated, onActivated, ref } from "vue";
import { ApiClientError, createApiClient } from "../api-client";
import { source1688ConsoleUrl, source1688OperatorAction } from "../source-1688-operator-action";
interface Source {
  id: string;
  code: string;
  name: string;
  provider_status: string;
  adapter_registered: boolean;
  health_status: string;
  last_checked_at: string | null;
  last_error_code: string | null;
  runtime_circuit_state: "open" | "closed";
  runtime_last_error_code: string | null;
  runtime_circuit_opened_at: string | null;
  runtime_recovery_gate_met: boolean;
}
const props = defineProps<{ apiBaseUrl: string; capabilities?: string[] }>();
const request = createApiClient(props.apiBaseUrl),
  sources = ref<Source[]>([]),
  loading = ref(false),
  checking = ref<string | null>(null),
  notice = ref(""),
  feedback = ref<Record<string, string>>({}),
  query = ref("");
let active = true,
  probeInFlight = false,
  controller: AbortController | undefined,
  revision = 0,
  activatedOnce = false;
const canManage = computed(() => props.capabilities?.includes("platform:superadmin") === true);
const matches = (s: Source) =>
  !query.value.trim() || s.name.toLowerCase().includes(query.value.trim().toLowerCase());
const common = computed(() =>
  sources.value.filter((s) => ["amazon_product", "1688_search"].includes(s.code) && matches(s)),
);
const others = computed(() =>
  sources.value.filter((s) => !["amazon_product", "1688_search"].includes(s.code) && matches(s)),
);
function status(s: Source) {
  if (s.provider_status !== "enabled") return "尚未启用";
  if (s.runtime_circuit_state === "open") return "已暂停，等待处理";
  return s.health_status === "ready"
    ? "最近检查通过"
    : s.health_status === "unknown"
      ? "尚未检查"
      : "需要检查";
}
function reason(s: Source) {
  const known = source1688OperatorAction(s);
  if (known) return `${known.title}：${known.instruction}`;
  if (s.runtime_circuit_state === "open" && s.runtime_recovery_gate_met)
    return "检查已通过，仍需按审计流程确认恢复；不会自动解除暂停。";
  const recent =
    Date.parse(s.last_checked_at || "") >= Date.parse(s.runtime_circuit_opened_at || "");
  const code =
    s.runtime_circuit_state === "open" && !recent ? s.runtime_last_error_code : s.last_error_code;
  if (["blocked_captcha", "captcha", "verification_required"].includes(code || ""))
    return "需要你手动完成验证码，请打开人工验证；验证页不会当作采集成功。";
  if (
    [
      "blocked_login",
      "credential_expired",
      "login_required",
      "session_expired",
      "login_expired",
    ].includes(code || "")
  )
    return "登录状态已失效，请更新该来源的 Cookie，再执行检查。";
  if (["timeout", "network_error", "dependency_unavailable"].includes(code || ""))
    return "采集连接未完成；这不代表 Cookie 失效，请先检查来源，不要反复重新登录。";
  if (s.provider_status !== "enabled")
    return "来源当前未启用。先完成登录与验证检查，再按原审计流程处理。";
  if (s.runtime_circuit_state === "open")
    return "来源因失败暂停，原因尚需检查确认；不会自动重新入队或重放失败任务。";
  return s.health_status === "ready"
    ? "检查通过不代表所有任务都已完成；实际结果请看“任务与进度”。"
    : "点击“检查是否可采集”核对真实连接、搜索和详情；打开页面不会自动检查。";
}
async function load() {
  if (!active || probeInFlight) return;
  controller?.abort();
  const current = new AbortController(),
    token = ++revision;
  controller = current;
  loading.value = true;
  notice.value = "";
  const timer = setTimeout(() => current.abort(), 12000);
  try {
    const r = await request<Source[]>("/platform/provider-adapters", { signal: current.signal });
    if (!Array.isArray(r.data)) throw new Error("source_metadata_invalid");
    if (active && token === revision) sources.value = r.data;
  } catch (e) {
    if (active && token === revision) {
      if (e instanceof ApiClientError && [401, 403].includes(e.status)) {
        sources.value = [];
        feedback.value = {};
      }
      notice.value =
        (e instanceof ApiClientError ? e.actionHint : "暂时无法读取来源，请重新刷新。") +
        (sources.value.length ? " 当前保留上次读取的状态。" : "");
    }
  } finally {
    clearTimeout(timer);
    if (token === revision) loading.value = false;
  }
}
async function check(s: Source) {
  if (probeInFlight || loading.value) return;
  probeInFlight = true;
  controller?.abort();
  const token = ++revision;
  checking.value = s.id;
  feedback.value[s.id] = "正在检查，请勿重复点击。";
  try {
    const r = await request<Source>(`/platform/provider-adapters/${s.id}/health-check`, {
      method: "POST",
    });
    if (active && token === revision) {
      sources.value = sources.value.map((x) => (x.id === s.id ? r.data : x));
      feedback.value[s.id] =
        (r.data.health_status === "ready"
          ? "检查通过。尚未自动恢复采集。"
          : "检查未通过，请按提示处理。") + ` 回执：${r.request_id}`;
    }
  } catch (e) {
    if (e instanceof ApiClientError && [401, 403].includes(e.status)) {
      sources.value = [];
      feedback.value = {};
      notice.value = e.actionHint;
    }
    if (active && token === revision)
      feedback.value[s.id] =
        e instanceof ApiClientError
          ? `${e.actionHint} 回执：${e.requestId}`
          : "检查结果未能确认，请刷新核对，不要反复提交。";
  } finally {
    if (token !== revision)
      feedback.value[s.id] = "上次检查请求已结束，请刷新来源核对结果；不会自动重试。";
    probeInFlight = false;
    checking.value = null;
  }
}
function stop() {
  active = false;
  ++revision;
  controller?.abort();
  loading.value = false;
}
onMounted(() => {
  void load();
});
onActivated(() => {
  active = true;
  if (activatedOnce) void load();
  activatedOnce = true;
});
onDeactivated(stop);
onBeforeUnmount(stop);
</script>
<template>
  <section class="collection-sources" aria-labelledby="collector-source-title">
    <header>
      <div>
        <h1 id="collector-source-title">采集来源</h1>
        <p>选择来源，处理登录或验证码，再查看任务结果。</p>
      </div>
      <button type="button" :disabled="loading || Boolean(checking)" @click="load">
        {{ loading ? "正在读取…" : "刷新来源" }}
      </button>
    </header>
    <p v-if="notice" role="alert">{{ notice }}</p>
    <label class="source-search"
      >查找采集来源<input v-model="query" type="search" placeholder="输入来源名称"
    /></label>
    <div class="source-cards">
      <article v-for="s in common" :key="s.id" :aria-label="s.name">
        <h2>{{ s.name }}</h2>
        <strong>{{ status(s) }}</strong>
        <p>{{ reason(s) }}</p>
        <div class="source-actions">
          <template v-if="canManage && s.code === '1688_search'"
            ><a :href="source1688ConsoleUrl" target="_blank" rel="noopener noreferrer"
              >更新 1688 Cookie ↗</a
            ><a :href="source1688ConsoleUrl" target="_blank" rel="noopener noreferrer"
              >1688 人工验证 ↗</a
            ></template
          >
          <template v-else-if="canManage && s.code === 'amazon_product'"
            ><RouterLink
              to="/platform-admin/credentials?provider_code=amazon_product&amp;mode=login"
              >更新 Amazon Cookie</RouterLink
            ><RouterLink to="/platform-admin/collection/browser-runtime"
              >Amazon 人工验证</RouterLink
            ></template
          >
          <button
            type="button"
            :disabled="loading || Boolean(checking) || !s.adapter_registered"
            @click="check(s)"
          >
            {{ checking === s.id ? "正在检查…" : "检查是否可采集" }}
          </button>
          <RouterLink
            v-if="s.runtime_circuit_state === 'open' && s.runtime_recovery_gate_met"
            to="/platform-admin/crawler-scheduler"
            >确认恢复采集</RouterLink
          >
        </div>
        <p v-if="s.code === '1688_search'" class="source-help">
          1688 的 Cookie 和验证码由星星共享采集节点维护。打开后进入“节点 → 对应采集节点的 Cookie
          按钮”；不要把 Cookie 发到聊天。
        </p>
        <p v-if="feedback[s.id]" role="status" aria-live="polite">{{ feedback[s.id] }}</p>
      </article>
    </div>
    <p v-if="!loading && !sources.length && !notice">尚未读取到采集来源，请刷新核对。</p>
    <details v-if="others.length">
      <summary>其他来源（{{ others.length }}）</summary>
      <div class="source-cards">
        <article v-for="s in others" :key="s.id">
          <h2>{{ s.name }}</h2>
          <strong>{{ status(s) }}</strong>
          <p>{{ reason(s) }}</p>
          <button
            type="button"
            :disabled="loading || Boolean(checking) || !s.adapter_registered"
            @click="check(s)"
          >
            检查是否可采集
          </button>
          <p v-if="feedback[s.id]" role="status">{{ feedback[s.id] }}</p>
        </article>
      </div>
    </details>
    <details class="source-advanced">
      <summary>高级设置（一般不需要操作）</summary>
      <RouterLink to="/platform-admin/providers">来源配置</RouterLink> ·
      <RouterLink to="/platform-admin/providers/adapters">详细诊断</RouterLink> ·
      <RouterLink to="/platform-admin/crawler-scheduler">暂停与审计恢复</RouterLink>
    </details>
  </section>
</template>
<style scoped>
.collection-sources header,
.source-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  justify-content: space-between;
}
.collection-sources h1 {
  margin: 0;
}
.collection-sources p {
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.source-search {
  display: grid;
  gap: 8px;
  margin: 20px 0;
  max-width: 480px;
}
.source-search input {
  min-height: 44px;
  padding: 10px;
  box-sizing: border-box;
  max-width: 100%;
}
.source-cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr));
  gap: 18px;
}
.source-cards article {
  border: 1px solid var(--so-border, #dce3eb);
  background: var(--surface-color, #fff);
  border-radius: 12px;
  padding: 20px;
  min-width: 0;
}
.source-cards h2 {
  font-size: 20px;
  margin: 0 0 12px;
}
.source-actions {
  justify-content: flex-start;
}
.source-actions a,
.collection-sources button {
  min-height: 44px;
  padding: 10px 14px;
  box-sizing: border-box;
}
.source-help {
  font-size: 13px;
  color: var(--text-secondary, #516174);
}
.source-advanced,
details {
  margin-top: 22px;
}
summary {
  cursor: pointer;
  min-height: 44px;
}
a:focus-visible,
button:focus-visible,
input:focus-visible,
summary:focus-visible {
  outline: 3px solid var(--so-primary, #2563eb);
  outline-offset: 3px;
}
</style>
