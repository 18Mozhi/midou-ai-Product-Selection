<script setup lang="ts">
import { defineAsyncComponent } from "vue";
import CollectionNavigation from "./CollectionNavigation.vue";
import CollectionIntakeControl from "./CollectionIntakeControl.vue";

const CollectionSourceCenter = defineAsyncComponent(() => import("./CollectionSourceCenter.vue"));
const CollectionVerificationCenter = defineAsyncComponent(
  () => import("./CollectionVerificationCenter.vue"),
);
const CollectionTaskCenter = defineAsyncComponent(() => import("./CollectionTaskCenter.vue"));

defineProps<{
  apiBaseUrl: string;
  routePath: string;
  accountRehearsal?: boolean;
  capabilities?: string[];
}>();
</script>

<template>
  <section class="provider-runtime-surface">
    <CollectionNavigation :route-path="routePath" :capabilities="capabilities" />
    <CollectionIntakeControl
      v-if="capabilities?.includes('platform:superadmin')"
      :api-base-url="apiBaseUrl"
    />
    <CollectionSourceCenter
      v-if="routePath === '/platform-admin/collection/overview'"
      :api-base-url="apiBaseUrl"
      :capabilities="capabilities"
    />
    <CollectionVerificationCenter
      v-else-if="routePath === '/platform-admin/collection/browser-runtime'"
      :api-base-url="apiBaseUrl"
      :capabilities="capabilities"
    />
    <CollectionTaskCenter v-else :api-base-url="apiBaseUrl" simplified />
  </section>
</template>
