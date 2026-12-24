<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, onActivated, onDeactivated, ref, watch } from "vue";
import { createApiClient, ApiClientError } from "../api-client";
import ConfirmDialog from "./ConfirmDialog.vue";
const props = defineProps<{ apiBaseUrl: string; mode: "cookies" | "verification" }>(),
  request = createApiClient(props.apiBaseUrl),
  base = "/platform/source-1688";
interface Account {
  account_id: string;
  name: string;
  enabled: boolean;
  configured: boolean;
  active: boolean;
  cookie_status: string;
  last_refresh_status: string;
  last_refresh_at: string | null;
}
interface View {
  state: string;
  owned: boolean;
  claim_id: string | null;
  image: string | null;
  width: number;
  height: number;
  cluster_sync: string;
}
interface Receipt {
  operation_id: string;
  status: string;
  action: string;
  claim_id?: string;
  audit_pending?: boolean;
  error_code?: string;
  nodes?: Array<{ node_id: number; status: string }>;
}
const node = ref(221),
  scope = ref("one"),
  accounts = ref<Account[]>([]),
  account = ref(""),
  cookieText = ref(""),
  fileName = ref(""),
  text = ref(""),
  view = ref<View | null>(null),
  receipt = ref<Receipt | null>(null),
  notice = ref(""),
  busy = ref(false),
  loading = ref(false),
  confirm = ref<"cookie" | "start" | "cancel" | null>(null),
  claim = ref<string | null>(null),
  lastKey = ref(""),
  frame = ref<HTMLImageElement | null>(null);
const current = computed(() => accounts.value.find((a) => a.account_id === account.value)),
  labels: Record<string, string> = {
    idle: "尚未打开验证",
    queued: "等待验证页面",
    logging_in: "正在打开登录页面",
    verification_required: "需要你手动验证",
    syncing: "登录完成，正在同步节点",
    success: "登录已完成",
    failed: "登录未完成，请检查后手动重试",
    cancelled: "已取消验证",
    expired: "验证已到期",
  };
const stateLabel = computed(() =>
    view.value ? labels[view.value.state] || "状态未确认" : "状态未确认",
  ),
  live = computed(
    () =>
      view.value?.owned === true &&
      !["idle", "success", "failed", "cancelled", "expired"].includes(view.value.state),
  );
let active = true,
  permitted = true,
  reading = false,
  generation = 0,
  timer: ReturnType<typeof setTimeout> | undefined,
  controller: AbortController | undefined;
let points: Array<{ type: string; x: number; y: number; delay?: number }> = [],
  pointer: number | null = null,
  lastPointAt = 0;
const error = (e: unknown) =>
  e instanceof ApiClientError ? e.actionHint : "操作回执未确认，请刷新核对，不要重复提交。";
function clearSecrets() {
  cookieText.value = "";
  fileName.value = "";
  text.value = "";
  points = [];
  pointer = null;
}
function clearTimer() {
  if (timer) clearTimeout(timer);
  timer = undefined;
}
function authFailure(e: unknown) {
  if (e instanceof ApiClientError && [401, 403].includes(e.status)) {
    permitted = false;
    receipt.value = null;
    lastKey.value = "";
    accounts.value = [];
    account.value = "";
    claim.value = null;
    view.value = null;
    clearSecrets();
    clearTimer();
  }
}
async function loadAccounts() {
  if (loading.value || busy.value || !active) return;
  const rev = ++generation;
  loading.value = true;
  controller?.abort();
  controller = new AbortController();
  const deadline = setTimeout(() => controller?.abort(), 12000);
  try {
    const r = await request<{ accounts: Account[] }>(
      `${base}/nodes/${props.mode === "verification" ? 221 : node.value}/accounts`,
      { signal: controller.signal },
    );
    if (!active || rev !== generation) return;
    if (!Array.isArray(r.data?.accounts)) throw Error("invalid_accounts");
    accounts.value = r.data.accounts.filter((a) => a.enabled);
    if (!accounts.value.some((a) => a.account_id === account.value))
      account.value = accounts.value.length === 1 ? accounts.value[0]!.account_id : "";
    permitted = true;
  } catch (e) {
    if (active && rev === generation) {
      accounts.value = [];
      account.value = "";
      authFailure(e);
      notice.value = error(e);
    }
  } finally {
    clearTimeout(deadline);
    if (rev === generation) loading.value = false;
  }
}
function schedule() {
  clearTimer();
  if (active && permitted && claim.value && live.value && !document.hidden)
    timer = setTimeout(() => void refresh(), 1500);
}
async function refresh() {
  if (!active || document.hidden || reading || busy.value) return;
  reading = true;
  const rev = generation;
  try {
    const r = await request<View>(base + "/verification" + (claim.value ? "/" + claim.value : ""));
    if (!active || rev !== generation) return;
    view.value = r.data;
    if (r.data.owned) claim.value = r.data.claim_id;
    else claim.value = null;
    permitted = true;
  } catch (e) {
    if (active && rev === generation) {
      authFailure(e);
      view.value = null;
      if (e instanceof ApiClientError && [403, 410].includes(e.status)) claim.value = null;
      notice.value = error(e);
    }
  } finally {
    reading = false;
    schedule();
  }
}
async function file(event: Event) {
  const input = event.target as HTMLInputElement,
    f = input.files?.[0];
  if (!f) return;
  const rev = generation;
  try {
    if (f.size > 2_000_000) throw Error("oversize");
    const value = await f.text();
    if (active && rev === generation) {
      cookieText.value = value;
      fileName.value = "已选择 Cookie 文件（内容不回显）";
    }
  } catch {
    notice.value = "文件读取失败或超过 2MB，请选择本人有权使用的 JSON/Netscape Cookie 文件。";
  } finally {
    input.value = "";
  }
}
function receiptNotice(r: Receipt) {
  if (r.audit_pending) return "节点回执已保留，但审计尚未补齐。不要再次写入节点，可单独补记审计。";
  if (r.status === "confirmed")
    return r.action === "cookie"
      ? "Cookie 更新已收到节点回执；这不等于采集已恢复。"
      : r.action === "verification_start"
        ? "人工会话已打开，请由你操作画面。"
        : r.action === "verification_cancel"
          ? "已收到取消回执。"
          : "人工操作已收到节点回执，请查看真实画面。";
  if (r.error_code === "source1688_verification_busy")
    return "节点已有进行中的验证。请先等待原会话结束，不会接管或覆盖其他会话。";
  if (r.error_code === "source1688_account_unavailable")
    return "部分节点没有同一启用账号，未继续更新。请核对节点与账号。";
  if (r.error_code === "source1688_audit_unavailable")
    return "审计不可用，未向节点执行写入。请联系管理员检查后再决定。";
  return "本次操作未全部确认。请逐项核对回执和真实状态，不会自动重试、恢复来源或重放任务。";
}
async function write(path: string, body: unknown) {
  if (busy.value || loading.value || !permitted || !active) return;
  clearTimer();
  busy.value = true;
  notice.value = "";
  const key = crypto.randomUUID();
  lastKey.value = key;
  try {
    const r = await request<Receipt>(base + path, { method: "POST", body, idempotencyKey: key });
    if (!active) return;
    receipt.value = r.data;
    notice.value = receiptNotice(r.data);
    if (r.data.claim_id && r.data.status === "confirmed") claim.value = r.data.claim_id;
    if (r.data.action === "verification_cancel" && r.data.status === "confirmed") {
      claim.value = null;
      view.value = null;
    }
  } catch (e) {
    authFailure(e);
    notice.value = error(e) + " 可点击“核对本次回执”，不会重新发送 Cookie 或人工操作。";
  } finally {
    busy.value = false;
    confirm.value = null;
    if (props.mode === "verification" && active) void refresh();
  }
}
async function execute() {
  if (confirm.value === "cookie") {
    const value = cookieText.value;
    cookieText.value = "";
    fileName.value = "";
    await write("/cookies", {
      account_id: account.value,
      node_ids: scope.value === "all" ? [221, 222, 223, 224, 225, 226] : [node.value],
      cookie_bundle: value,
    });
  } else if (confirm.value === "start") await write("/verification", { account_id: account.value });
  else if (confirm.value === "cancel" && claim.value)
    await write(`/verification/${claim.value}/cancel`, {});
}
async function lookup() {
  if (!lastKey.value || busy.value) return;
  busy.value = true;
  try {
    const r = await request<Receipt>(base + "/operations", {
      headers: { "idempotency-key": lastKey.value },
    });
    receipt.value = r.data;
    notice.value = receiptNotice(r.data);
    if (r.data.claim_id && r.data.status === "confirmed") claim.value = r.data.claim_id;
  } catch (e) {
    authFailure(e);
    notice.value = error(e);
  } finally {
    busy.value = false;
    if (props.mode === "verification") void refresh();
  }
}
async function finalize() {
  if (!receipt.value?.audit_pending || busy.value) return;
  await write(`/operations/${receipt.value.operation_id}/finalize`, {});
}
function coordinates(e: PointerEvent) {
  const rect = frame.value?.getBoundingClientRect();
  if (!rect || !rect.width || !rect.height) return null;
  return {
    x: Math.min(1099, Math.max(0, Math.round(((e.clientX - rect.left) * 1100) / rect.width))),
    y: Math.min(759, Math.max(0, Math.round(((e.clientY - rect.top) * 760) / rect.height))),
  };
}
function down(e: PointerEvent) {
  if (!live.value || busy.value || !claim.value || e.button !== 0) return;
  const p = coordinates(e);
  if (!p) return;
  e.preventDefault();
  pointer = e.pointerId;
  points = [{ type: "down", ...p, delay: 0 }];
  lastPointAt = performance.now();
  frame.value?.setPointerCapture(e.pointerId);
}
function move(e: PointerEvent) {
  if (pointer !== e.pointerId || points.length >= 158) return;
  const now = performance.now();
  if (now - lastPointAt < 80) return;
  const p = coordinates(e);
  if (p) {
    points.push({ type: "move", ...p, delay: Math.min(100, Math.round(now - lastPointAt)) });
    lastPointAt = now;
  }
}
async function up(e: PointerEvent) {
  if (pointer !== e.pointerId) return;
  const p = coordinates(e);
  pointer = null;
  if (!p || !claim.value) {
    points = [];
    return;
  }
  points.push({ type: "up", ...p, delay: 0 });
  const events = points;
  points = [];
  await write(`/verification/${claim.value}/events`, { events });
}
async function sendText() {
  if (!text.value || !claim.value || text.value.length > 100) return;
  const value = text.value;
  text.value = "";
  await write(`/verification/${claim.value}/events`, { events: [{ type: "text", text: value }] });
}
async function key(value: string) {
  if (!claim.value || !live.value) return;
  await write(`/verification/${claim.value}/events`, { events: [{ type: "key", key: value }] });
}
function stop() {
  active = false;
  generation++;
  clearTimer();
  controller?.abort();
  loading.value = false;
  clearSecrets();
  view.value = null;
}
function wake() {
  if (active && !document.hidden && props.mode === "verification") void refresh();
  else clearTimer();
}
watch(node, () => {
  account.value = "";
  clearSecrets();
  void loadAccounts();
});
watch(account, clearSecrets);
onMounted(() => {
  void loadAccounts();
  if (props.mode === "verification") void refresh();
  document.addEventListener("visibilitychange", wake);
});
onActivated(() => {
  if (!active) {
    active = true;
    void loadAccounts();
    if (props.mode === "verification") void refresh();
  }
});
onDeactivated(stop);
onBeforeUnmount(() => {
  stop();
  document.removeEventListener("visibilitychange", wake);
});
</script>
<template>
  <section
    class="source1688"
    :aria-label="mode === 'cookies' ? '1688 Cookie 管理' : '1688 人工验证'"
    :aria-busy="busy || loading"
  >
    <header>
      <div>
        <h2>{{ mode === "cookies" ? "更新 1688 Cookie" : "1688 人工验证" }}</h2>
        <p>
          {{
            mode === "cookies"
              ? "直接更新真实采集节点，不需要跳转其他平台。"
              : "在下方实际画面手动处理登录或验证码；不会自动解题。"
          }}
        </p>
      </div>
      <button type="button" :disabled="busy || loading" @click="loadAccounts">刷新账号</button>
    </header>
    <div class="source1688-fields">
      <label v-if="mode === 'cookies'"
        >采集节点<select v-model="node" aria-label="采集节点" :disabled="busy || loading">
          <option v-for="n in [221, 222, 223, 224, 225, 226]" :key="n" :value="n">
            采集节点 {{ n - 220 }}
          </option>
        </select></label
      >
      <p v-else>使用原固定人工验证节点，不切换出口或账号。</p>
      <label
        >1688 账号<select v-model="account" aria-label="1688 账号" :disabled="busy || loading">
          <option value="">请选择现有账号</option>
          <option v-for="a in accounts" :key="a.account_id" :value="a.account_id">
            {{ a.name }}{{ a.active ? " · 当前登录态" : "" }}
          </option>
        </select></label
      >
    </div>
    <p v-if="!loading && !accounts.length">未读到启用账号。请先刷新核对，不能自动选用其他账号。</p>
    <template v-if="mode === 'cookies'">
      <div class="source1688-fields">
        <label
          >更新范围<select v-model="scope" aria-label="更新范围" :disabled="busy">
            <option value="one">仅当前采集节点</option>
            <option value="all">六个采集节点的同一账号</option>
          </select></label
        ><label
          >1688 Cookie 文件<input
            type="file"
            accept=".json,.txt"
            :disabled="busy || !account"
            @change="file"
        /></label>
      </div>
      <p v-if="fileName" role="status">{{ fileName }}</p>
      <label
        >或粘贴 Cookie JSON（输入隐藏，不写入浏览器存储）<input
          v-model="cookieText"
          type="password"
          autocomplete="off"
          :disabled="busy || !account"
          maxlength="2000000"
      /></label>
      <div class="source1688-actions">
        <button
          type="button"
          :disabled="busy || loading || !permitted || !account || !cookieText.trim()"
          @click="confirm = 'cookie'"
        >
          保存 1688 Cookie</button
        ><RouterLink to="/platform-admin/collection/browser-runtime?provider_code=1688_search"
          >前往 1688 人工验证</RouterLink
        >
      </div>
    </template>
    <template v-else>
      <div class="source1688-actions">
        <button
          type="button"
          :disabled="busy || loading || !permitted || !current?.configured || live"
          @click="confirm = 'start'"
        >
          打开人工验证</button
        ><button type="button" :disabled="busy" @click="refresh">核对验证状态</button
        ><button v-if="claim && live" type="button" :disabled="busy" @click="confirm = 'cancel'">
          结束本次验证</button
        ><RouterLink to="/platform-admin/credentials?provider_code=1688_search"
          >更新 1688 Cookie</RouterLink
        >
      </div>
      <p role="status">
        {{ stateLabel
        }}<template v-if="view?.state === 'success'"
          >；{{
            view.cluster_sync === "confirmed"
              ? "节点同步已收到确认"
              : "节点同步尚未确认，请逐项检查"
          }}</template
        >
      </p>
      <div v-if="live && view?.image" class="source1688-screen">
        <img
          ref="frame"
          :src="view.image"
          alt="1688 当前人工验证画面，可手动点击或拖动"
          draggable="false"
          tabindex="0"
          @pointerdown="down"
          @pointermove="move"
          @pointerup="up"
          @pointercancel="
            points = [];
            pointer = null;
          "
          @keydown.enter.prevent="key('Enter')"
        />
      </div>
      <div v-if="live" class="source1688-fields">
        <label
          >输入到验证页面的文字（不保存）<input
            v-model="text"
            type="password"
            autocomplete="off"
            maxlength="100"
            :disabled="busy"
            @keydown.enter.prevent="sendText"
        /></label>
        <div class="source1688-actions">
          <button type="button" :disabled="busy || !text" @click="sendText">输入文字</button
          ><button
            v-for="k in ['Enter', 'Tab', 'Backspace', 'Escape', 'ArrowLeft', 'ArrowRight']"
            :key="k"
            type="button"
            :disabled="busy"
            @click="key(k)"
          >
            {{
              {
                Enter: "确认",
                Tab: "下一个输入框",
                Backspace: "退格",
                Escape: "退出当前弹层",
                ArrowLeft: "左移",
                ArrowRight: "右移",
              }[k]
            }}
          </button>
        </div>
      </div>
    </template>
    <p v-if="notice" role="status">{{ notice }}</p>
    <div v-if="lastKey" class="source1688-actions">
      <button type="button" :disabled="busy" @click="lookup">核对本次回执</button
      ><button v-if="receipt?.audit_pending" type="button" :disabled="busy" @click="finalize">
        补记审计回执
      </button>
    </div>
    <ul v-if="receipt?.nodes">
      <li v-for="n in receipt.nodes" :key="n.node_id">
        采集节点 {{ n.node_id - 220 }}：{{
          n.status === "confirmed" ? "已收到更新回执" : "更新未确认，请核对"
        }}
      </li>
    </ul>
    <p class="source1688-note">
      更新或验证完成不等于采集恢复。返回来源页检查图搜和同一货源详情，通过后再按审计流程恢复；不会重放死信。
    </p>
    <ConfirmDialog
      :open="Boolean(confirm)"
      :title="
        confirm === 'cookie'
          ? '更新 1688 Cookie？'
          : confirm === 'start'
            ? '打开 1688 人工验证？'
            : '结束本次人工验证？'
      "
      :description="
        confirm === 'cookie'
          ? `更新${scope === 'all' ? '六个采集节点的同一账号' : '当前采集节点'}，节点未确认时逐项报告，不自动重试。`
          : confirm === 'start'
            ? '打开原固定节点的所选账号，由你手动验证；成功后沿用原服务的共享节点同步，不接管其他会话。'
            : '只结束本次已接管的验证会话。'
      "
      impact="不重启服务，不调整并发，不解除来源熔断，不重放任务；Cookie、验证码文字和画面不进入审计正文。"
      :busy="busy"
      confirm-label="确认执行"
      @confirm="execute"
      @cancel="confirm = null"
    />
  </section>
</template>
<style scoped>
.source1688 {
  container: source1688 / inline-size;
  border: 1px solid var(--border-subtle, var(--so-border));
  border-radius: 16px;
  padding: 20px;
  background: var(--surface-panel, var(--so-panel));
  color: var(--text-primary, var(--so-text));
  min-width: 0;
}
.source1688 header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.source1688 h2 {
  font-size: 22px;
  margin: 0;
}
.source1688 p {
  font-size: 16px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.source1688 label {
  display: grid;
  gap: 8px;
  font-size: 16px;
  min-width: 0;
}
.source1688-fields {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  margin-block: 20px;
}
.source1688 input,
.source1688 select {
  width: 100%;
  min-width: 0;
}
.source1688 button,
.source1688 input,
.source1688 select,
.source1688-actions a {
  box-sizing: border-box;
  min-height: 44px;
  min-width: 44px;
  padding: 10px 12px;
  border: 1px solid var(--border-subtle, var(--so-border));
  border-radius: 8px;
  background: var(--surface-panel, var(--so-panel));
  color: inherit;
  font: inherit;
  font-size: 16px;
}
.source1688 button {
  cursor: pointer;
}
.source1688 button:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.source1688-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-block: 16px;
}
.source1688-actions a {
  display: inline-flex;
  align-items: center;
  text-decoration: none;
}
.source1688 :is(button, input, select, img, a):focus-visible {
  outline: 3px solid var(--focus-ring, var(--so-primary));
  outline-offset: 3px;
}
.source1688-screen {
  border: 1px solid var(--border-subtle, var(--so-border));
  border-radius: 8px;
  overflow: hidden;
  margin-top: 16px;
}
.source1688-screen img {
  display: block;
  width: 100%;
  height: auto;
  touch-action: none;
  user-select: none;
}
.source1688-note {
  color: var(--text-secondary, var(--so-text-muted));
}
@container source1688 (max-width:600px) {
  .source1688-fields {
    grid-template-columns: minmax(0, 1fr);
  }
  .source1688-actions > * {
    flex: 1 1 140px;
  }
}
</style>
