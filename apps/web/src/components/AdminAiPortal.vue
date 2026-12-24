<script setup lang="ts">
import { onMounted, ref } from "vue";
import { createApiClient } from "../api-client";
import AiProviderSettings from "./AiProviderSettings.vue";
defineProps<{ mode: "launcher" | "page"; pageHref: string }>();
const allowed = ref(false),
  loading = ref(true);
onMounted(async () => {
  try {
    const result = await createApiClient("")<{ platform_capabilities?: string[] }>(
      "/api/v1/me/navigation?shell=platform_admin",
    );
    allowed.value = result.data?.platform_capabilities?.includes("platform:superadmin") === true;
  } catch {
    allowed.value = false;
  } finally {
    loading.value = false;
  }
});
</script>
<template>
  <a v-if="mode === 'launcher' && allowed" class="admin-ai-launcher" :href="pageHref"
    >AI 服务配置</a
  >
  <main v-else-if="mode === 'page'" class="admin-ai-page">
    <header>
      <h1>管理员 AI 设置</h1>
      <a href="/platform-admin/credentials">返回管理后台</a>
    </header>
    <p v-if="loading" role="status">正在核验管理员权限…</p>
    <AiProviderSettings v-else-if="allowed" api-base-url="" />
    <p v-else role="alert">请使用超级管理员账号登录后打开此页面。<a href="/login">前往登录</a></p>
  </main>
</template>
<style scoped>
.admin-ai-launcher {
  position: fixed;
  right: 18px;
  bottom: 18px;
  z-index: 50;
  max-width: calc(100vw - 36px);
  padding: 12px 18px;
  border: 1px solid var(--so-primary-strong);
  border-radius: 8px;
  background: var(--so-primary-strong);
  color: var(--so-on-primary);
  font:
    600 14px/1.5 system-ui,
    sans-serif;
  text-decoration: none;
  box-shadow: var(--so-shadow);
}
.admin-ai-launcher:focus-visible {
  outline: 3px solid var(--so-focus);
  outline-offset: 3px;
}
.admin-ai-page {
  max-width: 1040px;
  margin: 24px auto;
  padding: 0 16px 32px;
  font:
    15px/1.6 system-ui,
    sans-serif;
  color: var(--so-text);
}
.admin-ai-page > header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 20px;
}
h1 {
  margin: 0;
  font-size: 24px;
}
a {
  color: var(--so-primary-strong);
}
@media (max-width: 640px) {
  .admin-ai-page {
    margin-top: 16px;
    padding: 0 8px 24px;
  }
  h1 {
    font-size: 20px;
  }
}
</style>
