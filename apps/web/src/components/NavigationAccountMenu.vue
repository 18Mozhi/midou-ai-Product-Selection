<script setup lang="ts">
import { ref } from "vue";
import AppIcon from "./AppIcon.vue";
import SessionLogout from "./SessionLogout.vue";
import type { NavigationShellKind } from "../navigation-shell-route-state";
import type { GuardSummary } from "../navigation-shell-types";
defineProps<{
  shell: NavigationShellKind;
  apiBaseUrl: string;
  routePath: string;
  retiredScope: boolean;
  allCapabilities: string[];
  guard: Pick<GuardSummary, "organization_name" | "roles"> | null;
}>();
const menu = ref<HTMLDetailsElement | null>(null);
function closeAccountMenu(restoreFocus = false) {
  if (!menu.value) return;
  menu.value.open = false;
  if (restoreFocus) menu.value.querySelector("summary")?.focus();
}
defineExpose({ close: closeAccountMenu });
</script>
<template>
  <details ref="menu" class="midou-account-menu" @keydown.esc.stop.prevent="closeAccountMenu(true)">
    <summary aria-label="账号菜单">
      <span class="midou-top-avatar" aria-hidden="true">
        <template v-if="guard?.organization_name?.trim()">
          {{ Array.from(guard.organization_name.trim())[0] }}
        </template>
        <AppIcon v-else name="person" :size="18" />
      </span>
      <AppIcon name="chevron" :size="14" />
    </summary>
    <div class="midou-account-menu-panel">
      <RouterLink to="/me" @click="closeAccountMenu()">个人中心</RouterLink>
      <RouterLink to="/me?section=appearance" @click="closeAccountMenu()">外观偏好</RouterLink>
      <RouterLink
        v-if="
          !retiredScope &&
          shell === 'platform_admin' &&
          routePath !== '/platform-admin' &&
          allCapabilities.includes('platform:superadmin')
        "
        to="/platform-admin/organizations/new"
        @click="closeAccountMenu()"
        >新建组织</RouterLink
      >
      <RouterLink
        v-else-if="
          shell === 'organization_admin' &&
          routePath !== '/org-admin' &&
          guard?.roles?.includes('organization_admin')
        "
        to="/org-admin/members"
        @click="closeAccountMenu()"
        >邀请成员</RouterLink
      >
      <SessionLogout :api-base-url="apiBaseUrl" />
    </div>
  </details>
</template>
