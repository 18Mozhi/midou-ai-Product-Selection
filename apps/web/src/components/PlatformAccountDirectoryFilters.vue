<script setup lang="ts">
import type { AccountTab } from "../platform-account-types";
import ResponsiveFilterDrawer from "./ResponsiveFilterDrawer.vue";

const props = defineProps<{
  tab: AccountTab;
  organizationListRoute: boolean;
  adminListRoute: boolean;
  filterLabel: string;
  activeFilterCount: number;
  searchPlaceholder: string;
  statusLabel: string;
  refreshing: boolean;
}>();

const query = defineModel<string>("query", { required: true });
const status = defineModel<string>("status", { required: true });
const emit = defineEmits<{
  (event: "apply-filters"): void;
  (event: "reset-filters"): void;
}>();
</script>

<template>
  <ResponsiveFilterDrawer :label="props.filterLabel" :active-count="props.activeFilterCount">
    <form
      class="account-filter"
      :class="{
        'account-filter--admins-c': props.adminListRoute,
        'account-filter--overview-c':
          !props.adminListRoute && !props.organizationListRoute && props.tab === 'organizations',
      }"
      @submit.prevent="emit('apply-filters')"
    >
      <label v-if="props.adminListRoute" class="admin-filter-field">
        <span>账号邮箱</span>
        <input
          v-model="query"
          :placeholder="props.searchPlaceholder"
          aria-describedby="admin-query-help"
        />
        <small id="admin-query-help">输入邮箱关键词，搜索后更新列表。</small>
      </label>
      <label v-else-if="props.organizationListRoute" class="organization-filter-field">
        <span>组织名称或标识</span>
        <input
          v-model="query"
          :placeholder="props.searchPlaceholder"
          aria-describedby="organization-query-help"
        />
        <small id="organization-query-help">按组织名称或标识查询，不按成员邮箱查询。</small>
      </label>
      <label
        v-else-if="!props.organizationListRoute && props.tab === 'organizations'"
        class="p39-filter-field"
      >
        <span id="p39-query-label">关键词</span>
        <input
          v-model="query"
          :placeholder="props.searchPlaceholder"
          aria-labelledby="p39-query-label"
          aria-describedby="p39-query-help"
        />
        <small id="p39-query-help"> 概览只展示组织记录。用户邮箱查询结果请到用户管理查看。 </small>
      </label>
      <label v-else class="account-query-field">
        <span>{{ props.searchPlaceholder }}</span>
        <input v-model="query" :placeholder="props.searchPlaceholder" />
      </label>
      <label v-if="props.adminListRoute" class="admin-filter-field">
        <span>账号状态</span>
        <select v-model="status" :aria-label="props.statusLabel">
          <option value="">日常账号（仅启用）</option>
          <option value="all">全部普通账号（含历史）</option>
          <option value="active">正常使用</option>
          <option value="disabled">已停用</option>
        </select>
      </label>
      <label v-else-if="props.organizationListRoute" class="organization-filter-field">
        <span>组织状态</span>
        <select v-model="status" :aria-label="props.statusLabel">
          <option value="">全部状态</option>
          <option value="active">正常使用</option>
          <option value="archived">已停用组织</option>
        </select>
      </label>
      <label
        v-else-if="!props.organizationListRoute && props.tab === 'organizations'"
        class="p39-filter-field"
      >
        <span>{{ props.statusLabel }}</span>
        <select v-model="status" :aria-label="props.statusLabel" aria-describedby="p39-status-help">
          <option value="">全部状态</option>
          <option value="active">正常使用</option>
          <option value="disabled">已停用</option>
          <option value="archived">已停用组织</option>
        </select>
        <small id="p39-status-help">“已停用”和“已停用组织”是不同的筛选值。</small>
      </label>
      <select v-else v-model="status" :aria-label="props.statusLabel">
        <option value="">{{ props.tab === "users" ? "日常账号（仅启用）" : "全部状态" }}</option>
        <option v-if="props.tab === 'users'" value="all">全部普通账号（含历史）</option>
        <option value="active">正常使用</option>
        <option v-if="!props.organizationListRoute" value="disabled">已停用</option>
        <option v-if="props.tab === 'organizations'" value="archived">已停用组织</option>
      </select>
      <small v-if="props.tab === 'users' || props.adminListRoute">
        日常只显示启用的普通账号；历史记录请选择“已停用”或“全部普通账号”。采集系统身份默认隐藏，输入完整邮箱可查询。
      </small>
      <div
        :class="{
          'admin-filter-actions': props.adminListRoute,
          'p39-filter-actions':
            !props.adminListRoute && !props.organizationListRoute && props.tab === 'organizations',
        }"
      >
        <button :disabled="props.refreshing">搜索</button>
        <button
          type="button"
          class="secondary"
          :disabled="!props.activeFilterCount || props.refreshing"
          @click="emit('reset-filters')"
        >
          重置
        </button>
      </div>
    </form>
  </ResponsiveFilterDrawer>
</template>

<style scoped>
/* The mobile drawer teleports out of the account page; controls must style themselves. */
.account-filter {
  display: grid;
  gap: 14px;
  min-width: 0;
}
.account-filter label {
  display: grid;
  gap: 6px;
  min-width: 0;
  color: var(--so-text);
}
.account-filter :is(input, select, button) {
  width: 100%;
  min-width: 0;
  min-height: 44px;
  padding: 10px 12px;
  border: 1px solid var(--so-border);
  border-radius: 4px;
  font-size: 16px;
  line-height: 1.5;
  background: var(--so-panel);
  color: var(--so-text);
}
.account-filter > div {
  display: flex;
  gap: 8px;
}
.account-filter button {
  background: var(--so-primary);
  border-color: var(--so-primary);
  color: var(--so-on-primary);
}
.account-filter button.secondary {
  background: var(--so-panel);
  color: var(--so-text);
  border-color: var(--so-border);
}
.account-filter button:disabled {
  opacity: 0.6;
}
.account-filter :is(input, select, button):focus-visible {
  outline: 3px solid var(--so-focus);
  outline-offset: 2px;
}
</style>
