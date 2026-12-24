<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { ApiClientError, createApiClient } from "../api-client";
import ConfirmDialog from "./ConfirmDialog.vue";
const props = defineProps<{ apiBaseUrl: string }>();
const request = createApiClient(props.apiBaseUrl);
interface State {
  automatic_enabled: boolean;
  intake_scope: "disabled" | "all" | "amazon_product" | "mixed";
  enabled_schedules: number;
  enabled_rules: number;
  waiting_tasks: number;
  resume_operation_id: string | null;
  restorable_schedules: number;
  restorable_rules: number;
  primary_account_restore?: {
    account_id: string | null;
    available: boolean;
    schedules: number;
    rules: number;
    skipped_schedules: number;
    skipped_rules: number;
  };
}
const state = ref<State | null>(null),
  loading = ref(false),
  busy = ref(false),
  open = ref(false),
  notice = ref(""),
  reason = ref(""),
  requestId = ref("");
const readable = ref(false);
const selectedScope = ref<"amazon_product" | "all">("amazon_product");
const pending = ref<{
  enabled: boolean;
  reason: string;
  resume_operation_id?: string;
  intake_scope?: "all" | "amazon_product";
  resume_account_scope?: "primary_account";
  resume_account_id?: string;
} | null>(null);
let key = "";
let controller: AbortController | undefined;
let alive = true;
async function load() {
  if (loading.value || busy.value) return;
  loading.value = true;
  controller = new AbortController();
  const timer = setTimeout(() => controller?.abort(), 12000);
  try {
    const r = await request<State>("/platform/collection-intake", { signal: controller.signal });
    if (!alive) return;
    if (
      !r.data ||
      typeof r.data.automatic_enabled !== "boolean" ||
      !["disabled", "all", "amazon_product", "mixed"].includes(r.data.intake_scope) ||
      ![
        r.data.enabled_schedules,
        r.data.enabled_rules,
        r.data.waiting_tasks,
        r.data.restorable_schedules,
        r.data.restorable_rules,
      ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      !(r.data.resume_operation_id === null || typeof r.data.resume_operation_id === "string") ||
      (r.data.primary_account_restore !== undefined &&
        (!r.data.primary_account_restore ||
          typeof r.data.primary_account_restore.available !== "boolean" ||
          !(
            r.data.primary_account_restore.account_id === null ||
            typeof r.data.primary_account_restore.account_id === "string"
          ) ||
          (r.data.primary_account_restore.available &&
            !r.data.primary_account_restore.account_id) ||
          ![
            r.data.primary_account_restore.schedules,
            r.data.primary_account_restore.rules,
            r.data.primary_account_restore.skipped_schedules,
            r.data.primary_account_restore.skipped_rules,
          ].every((n) => Number.isSafeInteger(n) && n >= 0)))
    )
      throw new Error("collection_intake_state_invalid");
    state.value = r.data;
    readable.value = true;
    if (!pending.value) notice.value = "";
  } catch (e) {
    readable.value = false;
    if (e instanceof ApiClientError && [401, 403].includes(e.status)) state.value = null;
    notice.value =
      e instanceof ApiClientError ? e.actionHint : "无法读取自动采集状态，请刷新重试。";
  } finally {
    clearTimeout(timer);
    loading.value = false;
  }
}
function confirmChange() {
  if (!state.value || !readable.value || busy.value) return;
  if (!state.value.automatic_enabled && !state.value.primary_account_restore?.available) {
    notice.value =
      "当前保留账号没有可恢复的原调度，或服务端尚未提供账号恢复范围。请核对配置，不会回退为恢复全部账号。";
    return;
  }
  if (!pending.value) {
    key = crypto.randomUUID();
    reason.value = state.value.automatic_enabled ? "管理员关闭自动采集" : "管理员开启自动采集";
  }
  notice.value = pending.value
    ? "上次操作结果尚未确认。再次确认只重试同一回执，不创建另一操作。"
    : "";
  open.value = true;
}
async function save() {
  if (busy.value || !state.value || !readable.value) return;
  if (!pending.value) {
    const enabled = !state.value.automatic_enabled;
    if (reason.value.trim().length < 2 || (enabled && !state.value.resume_operation_id)) {
      notice.value = "请填写至少两个字的操作原因，并先核对可恢复的原调度。";
      return;
    }
    pending.value = {
      enabled,
      reason: reason.value.trim(),
      ...(enabled
        ? {
            resume_operation_id: state.value.resume_operation_id!,
            intake_scope: selectedScope.value,
            resume_account_scope: "primary_account",
            resume_account_id: state.value.primary_account_restore!.account_id!,
          }
        : {}),
    };
  }
  busy.value = true;
  notice.value = "";
  try {
    const r = await request<{ operation_id: string }>("/platform/collection-intake", {
      method: "POST",
      body: pending.value,
      idempotencyKey: key,
    });
    requestId.value = r.request_id;
    notice.value = pending.value.enabled
      ? pending.value.intake_scope === "amazon_product"
        ? "仅 Amazon 自动采集已开启；1688 及历史恢复链未开启。"
        : "所有来源自动采集已开启。未恢复受阻来源，也未重放历史任务。"
      : "自动采集已关闭，排队和等待开始的任务已取消。历史记录仍保留。";
    if (pending.value.enabled) notice.value += " 仅恢复当前保留账号，其他账号保持关闭。";
    pending.value = null;
    open.value = false;
    busy.value = false;
    const success = notice.value;
    await load();
    notice.value = readable.value ? success : `${success} 状态读回失败，请刷新核对。`;
  } catch (e) {
    requestId.value = e instanceof ApiClientError ? e.requestId : "";
    if (e instanceof ApiClientError && [400, 401, 403, 409].includes(e.status)) {
      pending.value = null;
      open.value = false;
      if ([401, 403].includes(e.status)) state.value = null;
      notice.value = e.actionHint;
    } else {
      notice.value = "操作结果尚未确认，请核对状态；再次确认将使用同一回执重试，不会自动重复操作。";
    }
  } finally {
    busy.value = false;
  }
}
onMounted(load);
onBeforeUnmount(() => {
  alive = false;
  controller?.abort();
});
</script>
<template>
  <section class="intake-control" aria-labelledby="intake-heading" :aria-busy="loading || busy">
    <div>
      <h2 id="intake-heading">自动采集</h2>
      <p v-if="state && readable">
        <strong>{{ state.automatic_enabled ? "已开启" : "已关闭" }}</strong
        ><span v-if="state.automatic_enabled"
          >（{{
            state.intake_scope === "amazon_product"
              ? "仅 Amazon"
              : state.intake_scope === "all"
                ? "所有来源"
                : "混合范围，请核对"
          }}）</span
        >
        · 等待任务 {{ state.waiting_tasks }} 个
      </p>
      <p v-else>{{ loading ? "正在读取状态…" : "状态未确认" }}</p>
      <p class="intake-help">关闭后不再自动创建采集任务。开启不会解除来源暂停，也不会重放死信。</p>
    </div>
    <div class="intake-actions">
      <label v-if="state && !state.automatic_enabled" class="intake-scope-label" for="intake-scope"
        >开启范围
        <select
          id="intake-scope"
          v-model="selectedScope"
          :disabled="loading || busy || Boolean(pending)"
        >
          <option value="amazon_product">仅 Amazon（不启动 1688）</option>
          <option value="all">所有来源（原全局恢复）</option>
        </select>
      </label>
      <button type="button" :disabled="loading || busy" @click="load">刷新状态</button>
      <button
        type="button"
        :disabled="
          !state ||
          !readable ||
          loading ||
          busy ||
          (!pending &&
            !state.automatic_enabled &&
            (!state.resume_operation_id || !state.primary_account_restore?.available))
        "
        @click="confirmChange"
      >
        {{ pending ? "核对上次操作" : state?.automatic_enabled ? "关闭自动采集" : "开启自动采集" }}
      </button>
    </div>
    <p v-if="state && !state.automatic_enabled && !state.resume_operation_id" class="intake-help">
      没有可恢复的原调度，请先联系管理员核对采集配置。
    </p>
    <p
      v-else-if="state && !state.automatic_enabled && !state.primary_account_restore?.available"
      class="intake-help"
    >
      尚无当前保留账号的可恢复调度，或服务端尚未提供账号恢复范围；不会恢复其他账号。
    </p>
    <p v-if="notice && !open" role="status">
      {{ notice }}<span v-if="requestId"> 回执：{{ requestId }}</span>
    </p>
    <ConfirmDialog
      :open="open"
      :title="(pending?.enabled ?? !state?.automatic_enabled) ? '开启自动采集？' : '关闭自动采集？'"
      :description="
        (pending?.enabled ?? !state?.automatic_enabled)
          ? `${(pending?.intake_scope ?? selectedScope) === 'amazon_product' ? '仅允许 Amazon 新建任务；1688 和历史自动恢复链保持关闭。' : '恢复所有原有来源的自动链（包含符合条件的 1688）。'} 仅恢复当前保留账号：调度 ${state?.primary_account_restore?.schedules ?? 0} 项、规则 ${state?.primary_account_restore?.rules ?? 0} 项；跳过其他账号调度 ${state?.primary_account_restore?.skipped_schedules ?? 0} 项、规则 ${state?.primary_account_restore?.skipped_rules ?? 0} 项。不重新启用账号或转移归属；仅 Amazon 模式使用原有关键词规则。`
          : '停止自动创建，并取消当前排队和等待开始的任务；正在执行的任务需先自然结束。'
      "
      impact="不删除任务历史、商品结果、证据或审计。不修改来源熔断、Cookie 和并发。"
      :busy="busy"
      :status-message="notice"
      :status-request-id="requestId"
      confirm-label="确认执行"
      @confirm="save"
      @cancel="open = false"
    >
      <label for="intake-reason">操作原因</label>
      <textarea
        id="intake-reason"
        v-model="reason"
        :readonly="Boolean(pending)"
        :disabled="busy"
        minlength="2"
        maxlength="500"
        rows="2"
      />
    </ConfirmDialog>
  </section>
</template>
<style scoped>
.intake-control {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 20px;
  margin-block: 16px;
  border: 1px solid var(--border-subtle, var(--so-border));
  border-radius: 16px;
  background: var(--surface-panel, var(--so-panel));
  color: var(--text-primary, var(--so-text));
}
h2 {
  margin: 0;
  font-size: 20px;
}
p {
  margin: 8px 0 0;
  font-size: 16px;
}
.intake-help {
  color: var(--text-secondary, var(--so-text-muted));
}
.intake-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
button,
select,
textarea {
  font: inherit;
  font-size: 16px;
  min-height: 44px;
  border: 1px solid var(--border-subtle, var(--so-border));
  border-radius: 8px;
  padding: 10px 14px;
  background: var(--surface-panel, var(--so-panel));
  color: inherit;
}
button {
  cursor: pointer;
}
button:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}
button:focus-visible,
textarea:focus-visible {
  outline: 3px solid var(--focus-ring, var(--so-primary));
  outline-offset: 3px;
}
label,
textarea {
  display: block;
  width: 100%;
  box-sizing: border-box;
}
label {
  margin-bottom: 8px;
}
@media (max-width: 640px) {
  .intake-actions {
    width: 100%;
  }
  .intake-actions button {
    flex: 1;
  }
}
</style>
