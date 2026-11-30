<script setup lang="ts">
import { defineAsyncComponent } from "vue";
import CollectionNavigation from "./CollectionNavigation.vue";

const Alibaba1688AcceptanceCenter = defineAsyncComponent(
  () => import("./Alibaba1688AcceptanceCenter.vue"),
);
const CredentialAssetCenter = defineAsyncComponent(() => import("./CredentialAssetCenter.vue"));
const ProviderAdapterCenter = defineAsyncComponent(() => import("./ProviderAdapterCenter.vue"));
const ProviderRegistry = defineAsyncComponent(() => import("./ProviderRegistry.vue"));
const ProviderSourceCenter = defineAsyncComponent(() => import("./ProviderSourceCenter.vue"));

defineProps<{ apiBaseUrl: string; routePath: string; capabilities: string[] }>();
</script>

<template>
  <section class="provider-runtime-surface">
    <CollectionNavigation :route-path="routePath" :capabilities="capabilities" />
    <CredentialAssetCenter
      v-if="routePath === '/platform-admin/credentials'"
      :api-base-url="apiBaseUrl"
      simplified
    />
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
