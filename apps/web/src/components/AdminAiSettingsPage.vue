<script setup lang="ts">
import PlatformHelp from "./PlatformHelp.vue";
import AiProviderSettings from "./AiProviderSettings.vue";
defineProps<{ apiBaseUrl: string }>();
</script>
<template>
  <section class="admin-ai-workspace" aria-labelledby="admin-ai-title">
    <header class="admin-ai-workspace-heading">
      <h1 id="admin-ai-title">AI 服务配置</h1>
      <PlatformHelp label="AI 模型配置说明"
        >集中管理供应商与模型，测试、保存、一键切换。</PlatformHelp
      >
    </header>
    <AiProviderSettings :api-base-url="apiBaseUrl" embedded />
  </section>
</template>
<style scoped>
.admin-ai-workspace {
  min-width: 0;
  width: 100%;
  max-width: 1440px;
  margin-inline: auto;
}
.admin-ai-workspace-heading {
  margin-bottom: 24px;
}
h1 {
  margin: 0 0 8px;
  font-size: clamp(22px, 2vw, 28px);
  line-height: 1.4;
}
p {
  margin: 0;
  color: var(--so-text-muted, #536378);
  line-height: 1.6;
}
</style>
