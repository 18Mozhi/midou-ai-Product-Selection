<script setup lang="ts">
import AiProviderSettings from "./AiProviderSettings.vue";
defineProps<{ apiBaseUrl: string }>();
</script>
<template>
  <section class="admin-ai-workspace" aria-labelledby="admin-ai-title">
    <header class="admin-ai-workspace-heading">
      <h1 id="admin-ai-title">AI 服务配置</h1>
      <p>管理当前使用的 AI 供应商、接口和模型。保存后新任务使用新配置，无需重启服务。</p>
    </header>
    <AiProviderSettings :api-base-url="apiBaseUrl" embedded />
  </section>
</template>
<style scoped>
.admin-ai-workspace {
  min-width: 0;
  width: 100%;
}
.admin-ai-workspace-heading {
  margin-bottom: 20px;
}
h1 {
  margin: 0 0 8px;
  font-size: 24px;
  line-height: 1.4;
}
p {
  margin: 0;
  color: var(--so-text-muted, #536378);
  line-height: 1.6;
}
</style>
