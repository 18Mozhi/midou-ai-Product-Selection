<script setup lang="ts">
import { computed, defineAsyncComponent } from "vue";
import { useRoute } from "vue-router";
import CrawlerCaptchaHandoff from "./CrawlerCaptchaHandoff.vue";
const Source1688Operations = defineAsyncComponent(() => import("./Source1688Operations.vue"));
defineProps<{ apiBaseUrl: string; capabilities?: string[] }>();
const route = useRoute(),
  selected1688 = computed(() => route.query.provider_code === "1688_search");
</script>
<template>
  <section class="collection-verification">
    <h1>人工验证</h1>
    <p>只在出现验证码或登录失效时处理对应来源；没有验证会话不代表采集已恢复。</p>
    <nav class="provider-runtime-tabs" aria-label="选择验证来源">
      <RouterLink
        to="/platform-admin/collection/browser-runtime?provider_code=amazon_product"
        :aria-current="!selected1688 ? 'page' : undefined"
        >Amazon 人工验证</RouterLink
      >
      <RouterLink
        to="/platform-admin/collection/browser-runtime?provider_code=1688_search"
        :aria-current="selected1688 ? 'page' : undefined"
        >1688 人工验证</RouterLink
      >
    </nav>
    <Source1688Operations
      v-if="selected1688 && capabilities?.includes('platform:superadmin')"
      :api-base-url="apiBaseUrl"
      mode="verification"
    />
    <p v-else-if="selected1688">请由超级管理员接管人工验证。</p>
    <section v-else class="verification-source" aria-label="Amazon 人工验证">
      <h2>Amazon：处理下方真实验证会话</h2>
      <p>
        登录失效请先更新 Amazon
        Cookie；出现真实验证码会话时，再打开画面由你处理。搜索和同一商品详情的两条采集支路都通过后，才可按原审计流程恢复。
      </p>
      <RouterLink to="/platform-admin/credentials?provider_code=amazon_product&amp;mode=login"
        >更新 Amazon Cookie</RouterLink
      >
      <CrawlerCaptchaHandoff :api-base-url="apiBaseUrl" />
    </section>
    <RouterLink to="/platform-admin/collection/overview">处理后返回来源检查</RouterLink>
  </section>
</template>
<style scoped>
.verification-source {
  border: 1px solid var(--so-border);
  border-radius: 12px;
  padding: 20px;
  margin: 18px 0;
  background: var(--surface-color, var(--so-panel));
}
.collection-verification p {
  line-height: 1.7;
  overflow-wrap: anywhere;
}
.collection-verification a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
}
.collection-verification h2 {
  font-size: 20px;
}
</style>
