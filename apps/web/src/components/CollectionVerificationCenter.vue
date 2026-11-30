<script setup lang="ts">
import CrawlerCaptchaHandoff from "./CrawlerCaptchaHandoff.vue";
import { source1688ConsoleUrl } from "../source-1688-operator-action";
defineProps<{ apiBaseUrl: string }>();
</script>
<template>
  <section class="collection-verification">
    <h1>人工验证</h1>
    <p>只在出现验证码或登录失效时处理对应来源；没有验证会话不代表采集已恢复。</p>
    <section class="verification-source" aria-label="1688 人工验证">
      <h2>1688：在采集节点处理</h2>
      <p>
        实际采集使用星星共享节点的登录状态。进入“节点 → 对应采集节点的 Cookie 按钮”，更新
        Cookie、重新登录或手动过验证码。
      </p>
      <a :href="source1688ConsoleUrl" target="_blank" rel="noopener noreferrer"
        >打开 1688 Cookie 与人工验证 ↗</a
      >
    </section>
    <section class="verification-source" aria-label="Amazon 人工验证">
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
  border: 1px solid var(--so-border, #dce3eb);
  border-radius: 12px;
  padding: 20px;
  margin: 18px 0;
  background: var(--surface-color, #fff);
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
