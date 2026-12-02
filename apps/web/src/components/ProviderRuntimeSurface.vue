<script setup lang="ts">
import { computed, defineAsyncComponent } from "vue";
import { useRoute } from "vue-router";
import CollectionNavigation from "./CollectionNavigation.vue";

const Alibaba1688AcceptanceCenter = defineAsyncComponent(
  () => import("./Alibaba1688AcceptanceCenter.vue"),
);
const AiProviderSettings = defineAsyncComponent(() => import("./AiProviderSettings.vue"));
const CredentialAssetCenter = defineAsyncComponent(() => import("./CredentialAssetCenter.vue"));
const Source1688Operations = defineAsyncComponent(() => import("./Source1688Operations.vue"));
const route = useRoute(),
  selectedAi = computed(() => route.query.section === "ai"),
  selected1688 = computed(() => route.query.provider_code === "1688_search");
const ProviderAdapterCenter = defineAsyncComponent(() => import("./ProviderAdapterCenter.vue"));
const ProviderRegistry = defineAsyncComponent(() => import("./ProviderRegistry.vue"));
const ProviderSourceCenter = defineAsyncComponent(() => import("./ProviderSourceCenter.vue"));

defineProps<{ apiBaseUrl: string; routePath: string; capabilities: string[] }>();
</script>

<template>
  <section class="provider-runtime-surface">
    <CollectionNavigation :route-path="routePath" :capabilities="capabilities" />
    <section v-if="routePath === '/platform-admin/credentials'">
      <nav class="provider-runtime-tabs" aria-label="选择 Cookie 或 AI 配置">
        <RouterLink
          to="/platform-admin/credentials?provider_code=amazon_product"
          :aria-current="!selected1688 && !selectedAi ? 'page' : undefined"
          >Amazon Cookie</RouterLink
        >
        <RouterLink
          to="/platform-admin/credentials?provider_code=1688_search"
          :aria-current="selected1688 ? 'page' : undefined"
          >1688 Cookie</RouterLink
        >
        <RouterLink
          v-if="capabilities.includes('platform:superadmin')"
          to="/platform-admin/credentials?section=ai"
          :aria-current="selectedAi ? 'page' : undefined"
          >AI 服务配置</RouterLink
        >
      </nav>
      <AiProviderSettings
        v-if="selectedAi && capabilities.includes('platform:superadmin')"
        :api-base-url="apiBaseUrl"
      />
      <p v-else-if="selectedAi">请由超级管理员配置 AI 服务。</p>
      <Source1688Operations
        v-else-if="selected1688 && capabilities.includes('platform:superadmin')"
        :api-base-url="apiBaseUrl"
        mode="cookies"
      />
      <p v-else-if="selected1688">请由超级管理员更新采集登录状态。</p>
      <CredentialAssetCenter v-else :api-base-url="apiBaseUrl" simplified />
    </section>
    <ProviderSourceCenter
      v-else-if="routePath === '/platform-admin/providers/sources'"
      :api-base-url="apiBaseUrl"
    />
    <Alibaba1688AcceptanceCenter
      v-else-if="routePath === '/platform-admin/providers/sources/1688-acceptance'"
      :api-base-url="apiBaseUrl"
    />
    <ProviderAdapterCenter
      v-else-if="routePath === '/platform-admin/providers/adapters'"
      :api-base-url="apiBaseUrl"
    />
    <ProviderRegistry v-else :api-base-url="apiBaseUrl" />
  </section>
</template>
