<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, onDeactivated, onActivated, ref, watch } from "vue";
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
  monitor_mode?: string;
  configuration_changed?: boolean;
}
interface Monitor {
  status: string;
  interval_ms: number;
  last_tick_at: string | null;
  last_probe_at: string | null;
  last_error_code: string | null;
}
const props = defineProps<{ apiBaseUrl: string; capabilities?: string[] }>();
const request = createApiClient(props.apiBaseUrl),
  sources = ref<Source[]>([]),
  loading = ref(false),
  checking = ref<string | null>(null),
  notice = ref(""),
  feedback = ref<Record<string, string>>({}),
  query = ref(""),
  filter = ref("all"),
  page = ref(1),
  clock = ref(Date.now()),
  readFailed = ref(false);
const monitor = ref<Monitor | null>(null),
  canManage = computed(() => props.capabilities?.includes("platform:superadmin") === true);
let active = true,
  permitted = true,
  probeInFlight = false,
  controller: AbortController | undefined,
  revision = 0,
  activatedOnce = false,
  timer: ReturnType<typeof setTimeout> | undefined;
const pageSize = 20,
  refreshMs = 10000;
const stale = (s: Source) => {
  const t = Date.parse(s.last_checked_at || "");
  return (
    s.configuration_changed === true ||
    !Number.isFinite(t) ||
    t > clock.value + 5000 ||
    clock.value - t > (monitor.value?.interval_ms || 300000)
  );
};
function bucket(s: Source) {
  if (s.provider_status !== "enabled") return "paused";
  if (
    !s.adapter_registered ||
    s.monitor_mode === "terms_required" ||
    s.runtime_circuit_state === "open" ||
    ["blocked", "degraded"].includes(s.health_status)
  )
    return "needs";
  if (s.health_status !== "ready" || stale(s)) return "waiting";
  return "ready";
}
const filters = [
  { key: "all", label: "全部来源" },
  { key: "ready", label: "可采集" },
  { key: "needs", label: "需处理" },
  { key: "waiting", label: "待检查" },
  { key: "paused", label: "已停用" },
];
const count = (key: string) =>
  key === "all" ? sources.value.length : sources.value.filter((s) => bucket(s) === key).length;
const filtered = computed(() =>
  sources.value
    .filter(
      (s) =>
        (filter.value === "all" || bucket(s) === filter.value) &&
        (!query.value.trim() || s.name.toLowerCase().includes(query.value.trim().toLowerCase())),
    )
    .sort((a, b) => {
      const rank = (s: Source) =>
        s.code === "amazon_product" ? 0 : s.code === "1688_search" ? 1 : 2;
      return rank(a) - rank(b) || a.name.localeCompare(b.name, "zh-CN") || a.id.localeCompare(b.id);
    }),
);
const pages = computed(() => Math.max(1, Math.ceil(filtered.value.length / pageSize))),
  visible = computed(() =>
    filtered.value.slice((page.value - 1) * pageSize, page.value * pageSize),
  );
watch([query, filter], () => (page.value = 1));
watch(pages, (n) => {
  if (page.value > n) page.value = n;
});
function status(s: Source) {
  if (!s.adapter_registered) return "尚无采集实现";
  if (s.monitor_mode === "terms_required") return "需确认来源授权";
  if (s.runtime_circuit_state === "open") return "已暂停，等待处理";
  if (s.configuration_changed) return "配置已更新，待检查";
  if (Date.parse(s.last_checked_at || "") > clock.value + 5000) return "检查时间异常，请复核";
  if (s.health_status === "blocked") return "需要人工处理";
  if (s.health_status === "degraded") return "检查未通过";
  if (stale(s)) return s.last_checked_at ? "检查已过期" : "尚未检查";
  return s.health_status === "ready" ? "最近检查通过" : "尚未检查";
}
function checkedTime(v: string | null) {
  const t = Date.parse(v || "");
  return Number.isFinite(t)
    ? new Date(t).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      })
    : "未检查";
}
const monitorLabel = computed(() => {
  if (!monitor.value) return "巡检状态未确认";
  if (monitor.value.status === "error") return "巡检异常";
  if (monitor.value.status !== "running") return "后台巡检未运行";
  if (
    !monitor.value.last_tick_at ||
    clock.value - Date.parse(monitor.value.last_tick_at) >
      Math.max(60000, monitor.value.interval_ms)
  )
    return "巡检延迟，请核对";
  return "后台持续巡检中";
});
function reason(s: Source) {
  if (s.monitor_mode === "terms_required") return "来源使用授权尚未确认，请先处理授权。";
  if (s.configuration_changed) return "配置变化后尚未完成新检查。";
  if (Date.parse(s.last_checked_at || "") > clock.value + 5000)
    return "检查时间晚于当前时间，不能当作有效通过。";
  if (s.runtime_circuit_state === "open" && s.runtime_recovery_gate_met && stale(s))
    return "上次检查已过期，请重新检查后再确认恢复。";
  const known = source1688OperatorAction(s);
  if (known) return `${known.title}：${known.instruction}`;
  if (s.runtime_circuit_state === "open" && s.runtime_recovery_gate_met)
    return "检查已通过，仍需按审计流程确认恢复；不会自动解除暂停。";
  const recent =
    Date.parse(s.last_checked_at || "") >= Date.parse(s.runtime_circuit_opened_at || "");
  const code =
    s.runtime_circuit_state === "open" && !recent ? s.runtime_last_error_code : s.last_error_code;
  if (s.code === "amazon_product" && code === "amazon_delivery_postal_unverified")
    return "页面未确认本平台要求的收货地区；这不是 Cookie 过期或网络超时。请先核对采集会话地区，再检查；不会自动修改账号地址或解除暂停。";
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
  if (s.health_status === "ready")
    return stale(s) ? "上次结果已过期，等待新实测。" : "连接与解析检查通过。";
  return s.monitor_mode === "automatic" ? "后台将按顺序检测。" : "请手动检查此来源。";
}

function clearTimer() {
  if (timer) clearTimeout(timer);
  timer = undefined;
}
function schedule() {
  clearTimer();
  if (active && permitted && !document.hidden) timer = setTimeout(() => void load(), refreshMs);
}
async function load() {
  if (!active || document.hidden || probeInFlight || loading.value) return;
  clearTimer();
  controller?.abort();
  const current = new AbortController(),
    token = ++revision;
  controller = current;
  loading.value = true;
  const deadline = setTimeout(() => current.abort(), 12000);
  try {
    const r = await request<Source[]>("/platform/provider-adapters/status", {
      signal: current.signal,
    });
    if (!Array.isArray(r.data)) throw Error("source_metadata_invalid");
    if (active && token === revision) {
      sources.value = r.data;
      const m = (r.meta as { monitor?: Monitor } | undefined)?.monitor;
      monitor.value =
        m &&
        typeof m.status === "string" &&
        Number.isFinite(m.interval_ms) &&
        m.interval_ms >= 60000
          ? m
          : null;
      clock.value = Date.now();
      notice.value = "";
      readFailed.value = false;
      permitted = true;
    }
  } catch (e) {
    if (active && token === revision) {
      readFailed.value = true;
      if (e instanceof ApiClientError && [401, 403].includes(e.status)) {
        sources.value = [];
        monitor.value = null;
        feedback.value = {};
        permitted = false;
      }
      notice.value =
        (e instanceof ApiClientError ? e.actionHint : "暂时无法读取来源，请重新刷新。") +
        (sources.value.length ? " 当前显示上次状态，不代表最新实测。" : "");
    }
  } finally {
    clearTimeout(deadline);
    if (token === revision) {
      clock.value = Date.now();
      loading.value = false;
    }
    schedule();
  }
}
async function check(s: Source) {
  if (
    !active ||
    readFailed.value ||
    !permitted ||
    probeInFlight ||
    loading.value ||
    !s.adapter_registered
  )
    return;
  clearTimer();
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
      sources.value = sources.value.map((x) =>
        x.id === s.id ? { ...x, ...r.data, configuration_changed: false } : x,
      );
      clock.value = Date.now();
      feedback.value[s.id] =
        (r.data.health_status === "ready"
          ? "检查通过。尚未自动恢复采集。"
          : "检查未通过，请按提示处理。") + ` 回执：${r.request_id}`;
    }
  } catch (e) {
    if (active && token === revision) {
      if (e instanceof ApiClientError && [401, 403].includes(e.status)) {
        sources.value = [];
        monitor.value = null;
        feedback.value = {};
        notice.value = e.actionHint;
        permitted = false;
        readFailed.value = true;
      } else
        feedback.value[s.id] =
          e instanceof ApiClientError
            ? `${e.actionHint} 回执：${e.requestId}`
            : "检查结果未能确认，请刷新核对，不要反复提交。";
    }
  } finally {
    probeInFlight = false;
    checking.value = null;
    schedule();
  }
}
function stop() {
  active = false;
  ++revision;
  controller?.abort();
  clearTimer();
  loading.value = false;
}
function wake() {
  if (active && !document.hidden && permitted) void load();
  else clearTimer();
}
onMounted(() => {
  void load();
  document.addEventListener("visibilitychange", wake);
  window.addEventListener("focus", wake);
});
onActivated(() => {
  active = true;
  if (activatedOnce) void load();
  activatedOnce = true;
});
onDeactivated(stop);
onBeforeUnmount(() => {
  stop();
  document.removeEventListener("visibilitychange", wake);
  window.removeEventListener("focus", wake);
});
</script>
<template>
  <section class="collection-sources" aria-labelledby="collector-source-title">
    <header class="source-header">
      <div>
        <h1 id="collector-source-title">采集来源</h1>
        <p>先看来源是否可用，再处理登录或验证。</p>
      </div>
      <button type="button" :disabled="loading || Boolean(checking)" @click="load">
        {{ loading ? "正在读取…" : "刷新来源" }}
      </button>
    </header>
    <div class="source-monitor" role="status">
      <strong>{{ monitorLabel }}</strong
      ><span>最近实测：{{ checkedTime(monitor?.last_probe_at ?? null) }}</span
      ><span>公开来源自动检查；登录、验证码与未接入来源不会冒充检查通过。</span>
    </div>
    <p v-if="notice" role="alert">{{ notice }}</p>
    <div class="source-toolbar">
      <label class="source-search"
        >查找采集来源<input v-model="query" type="search" placeholder="输入来源名称" /></label
      ><span>共 {{ filtered.length }} 个来源</span>
    </div>
    <div class="source-filters" aria-label="筛选来源状态">
      <button
        v-for="f in filters"
        :key="f.key"
        type="button"
        :aria-pressed="filter === f.key"
        @click="filter = f.key"
      >
        {{ f.label }} {{ count(f.key) }}
      </button>
    </div>
    <div class="source-list" :aria-busy="loading">
      <article v-for="s in visible" :key="s.id" :aria-label="s.name" :data-source-id="s.id">
        <div class="source-identity">
          <h2>{{ s.name }}</h2>
          <span v-if="s.provider_status !== 'enabled'" class="source-paused">来源未启用</span
          ><small>{{
            s.monitor_mode === "automatic"
              ? "后台自动检查"
              : s.monitor_mode === "terms_required"
                ? "需先确认来源使用授权"
                : !s.adapter_registered
                  ? "尚未接入真实适配器"
                  : "手动检查"
          }}</small>
        </div>
        <div class="source-health" :data-state="bucket(s)">
          <strong>{{ status(s) }}</strong
          ><time v-if="s.last_checked_at" :datetime="s.last_checked_at">{{
            checkedTime(s.last_checked_at)
          }}</time
          ><span v-else>没有实测记录</span
          ><small v-if="s.monitor_mode === 'automatic' && s.health_status === 'blocked'"
            >已停止自动重试，请手动复核</small
          >
        </div>
        <p class="source-reason">{{ reason(s) }}</p>
        <div class="source-actions">
          <template v-if="canManage && s.code === '1688_search'"
            ><RouterLink to="/platform-admin/credentials?provider_code=1688_search"
              >更新 1688 Cookie</RouterLink
            ><RouterLink :to="source1688ConsoleUrl">1688 人工验证</RouterLink></template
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
            :disabled="
              loading || Boolean(checking) || !s.adapter_registered || readFailed || !permitted
            "
            @click="check(s)"
          >
            {{ checking === s.id ? "正在检查…" : "检查是否可采集" }}
          </button>
          <RouterLink
            v-if="
              s.runtime_circuit_state === 'open' &&
              s.runtime_recovery_gate_met &&
              !stale(s) &&
              s.monitor_mode !== 'terms_required'
            "
            to="/platform-admin/crawler-scheduler"
            >确认恢复采集</RouterLink
          >
        </div>
        <p v-if="feedback[s.id]" class="source-feedback" role="status">{{ feedback[s.id] }}</p>
      </article>
    </div>
    <p v-if="!loading && !filtered.length">
      {{
        sources.length
          ? "没有符合条件的来源，请换个名称或状态。"
          : notice
            ? "来源状态尚未确认。"
            : "尚未读取到采集来源，请刷新核对。"
      }}
    </p>
    <nav v-if="filtered.length > pageSize" class="source-pagination" aria-label="来源分页">
      <button type="button" :disabled="page === 1" @click="page--">上一页</button
      ><span>第 {{ page }} / {{ pages }} 页</span
      ><button type="button" :disabled="page >= pages" @click="page++">下一页</button>
    </nav>
    <details class="source-advanced">
      <summary>高级设置</summary>
      <RouterLink to="/platform-admin/providers">来源配置</RouterLink> ·
      <RouterLink to="/platform-admin/providers/adapters">详细诊断</RouterLink> ·
      <RouterLink to="/platform-admin/crawler-scheduler">暂停与审计恢复</RouterLink>
    </details>
  </section>
</template>
<style scoped>
.collection-sources {
  container: source-center / inline-size;
  color: var(--text-primary, var(--so-text));
  min-width: 0;
}
h1,
h2,
p {
  margin: 0;
}
h1 {
  font-size: 24px;
}
h2 {
  font-size: 18px;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
p {
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.source-header,
.source-toolbar,
.source-pagination {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.source-header p {
  margin-top: 8px;
  color: var(--text-secondary, var(--so-text-muted));
}
.source-monitor {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px 24px;
  margin-block: 20px;
  padding: 16px;
  background: var(--surface-panel, var(--so-panel-soft));
  border: 1px solid var(--border-subtle, var(--so-border));
  border-radius: 12px;
  font-size: 14px;
}
.source-monitor span {
  color: var(--text-secondary, var(--so-text-muted));
}
.source-toolbar {
  margin-block: 20px 12px;
}
.source-search {
  display: grid;
  gap: 8px;
  flex: 1;
  max-width: 480px;
  min-width: min(100%, 260px);
}
.source-search input {
  width: 100%;
  box-sizing: border-box;
}
.source-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 16px;
}
.source-filters button[aria-pressed="true"] {
  border-color: var(--focus-ring, var(--so-primary));
  background: var(--surface-panel, var(--so-panel-soft));
  box-shadow: inset 0 0 0 1px var(--focus-ring, var(--so-primary));
}
button,
input,
.source-actions a {
  font: inherit;
  font-size: 16px;
  min-height: 44px;
  min-width: 44px;
  border: 1px solid var(--border-subtle, var(--so-border));
  border-radius: 8px;
  padding: 10px 12px;
  background: var(--surface-panel, var(--so-panel));
  color: inherit;
  box-sizing: border-box;
}
button {
  cursor: pointer;
}
button:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}
button:focus-visible,
input:focus-visible,
a:focus-visible,
summary:focus-visible {
  outline: 3px solid var(--focus-ring, var(--so-primary));
  outline-offset: 3px;
}
.source-list {
  border: 1px solid var(--border-subtle, var(--so-border));
  border-radius: 16px;
  overflow: hidden;
  background: var(--surface-panel, var(--so-panel));
}
.source-list article {
  display: grid;
  grid-template-columns: minmax(160px, 1fr) minmax(150px, 0.9fr) minmax(180px, 1.4fr) minmax(
      170px,
      1fr
    );
  gap: 20px;
  align-items: start;
  padding: 20px;
}
.source-list article + article {
  border-top: 1px solid var(--border-subtle, var(--so-border));
}
.source-identity,
.source-health {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.source-identity small,
.source-health small,
.source-health time,
.source-health > span {
  font-size: 14px;
  color: var(--text-secondary, var(--so-text-muted));
}
.source-health strong {
  font-size: 16px;
}
.source-health[data-state="ready"] strong {
  color: var(--success-text, var(--so-success));
}
.source-health[data-state="needs"] strong {
  color: var(--danger-text, var(--so-danger));
}
.source-paused {
  font-size: 14px;
  color: var(--text-secondary, var(--so-text-muted));
}
.source-reason {
  font-size: 16px;
  min-width: 0;
}
.source-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}
.source-actions a {
  display: inline-flex;
  align-items: center;
  text-decoration: none;
  overflow-wrap: anywhere;
}
.source-feedback {
  grid-column: 1/-1;
  font-size: 14px;
}
.source-pagination {
  justify-content: center;
  margin-top: 20px;
}
.source-advanced {
  margin-top: 24px;
  font-size: 16px;
}
.source-advanced summary {
  min-height: 44px;
  cursor: pointer;
  line-height: 44px;
}
@media (max-width: 1100px) {
  .source-list article {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }
  .source-actions {
    grid-column: 2;
    grid-row: 2;
  }
  .source-reason {
    grid-column: 1;
    grid-row: 2;
  }
}
@media (max-width: 600px) {
  .source-list article {
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
    padding: 16px;
  }
  .source-actions,
  .source-reason {
    grid-column: auto;
    grid-row: auto;
  }
  .source-actions > * {
    flex: 1 1 140px;
  }
  .source-toolbar > span {
    width: 100%;
  }
  .source-filters button {
    flex: 1 1 auto;
  }
  .source-monitor {
    align-items: flex-start;
    flex-direction: column;
  }
}

@container source-center (max-width: 1000px) {
  .source-list article {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }
  .source-actions {
    grid-column: 2;
    grid-row: 2;
  }
  .source-reason {
    grid-column: 1;
    grid-row: 2;
  }
}
@container source-center (max-width: 560px) {
  .source-list article {
    grid-template-columns: minmax(0, 1fr);
    gap: 12px;
    padding: 16px;
  }
  .source-actions,
  .source-reason {
    grid-column: auto;
    grid-row: auto;
  }
  .source-actions > * {
    flex: 1 1 140px;
  }
}
</style>
