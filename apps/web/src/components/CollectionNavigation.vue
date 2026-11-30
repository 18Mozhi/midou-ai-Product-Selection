<script setup lang="ts">
defineProps<{ routePath: string; capabilities?: string[] }>();
const links: ReadonlyArray<readonly [string, string]> = [
  ["/platform-admin/collection/overview", "采集来源"],
  ["/platform-admin/collection", "任务与进度"],
  ["/platform-admin/credentials", "Cookie 与登录"],
  ["/platform-admin/collection/browser-runtime", "人工验证"],
];
</script>
<template>
  <nav class="provider-runtime-tabs" aria-label="采集常用操作">
    <template v-for="[path, label] in links" :key="path"
      ><RouterLink
        v-if="
          path !== '/platform-admin/credentials' || capabilities?.includes('platform:superadmin')
        "
        :to="path"
        :aria-current="routePath === path ? 'page' : undefined"
        >{{ label }}</RouterLink
      ></template
    >
  </nav>
</template>
