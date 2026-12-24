<script setup lang="ts">
import type { TrendDetail } from "./trend-workspace-types";
defineProps<{ pagination: TrendDetail["evidence_pagination"]; busy?: boolean; error?: string }>();
const emit = defineEmits<{ page: [page: number] }>();
</script>
<template>
  <nav
    v-if="pagination && (pagination.page > 1 || pagination.has_more)"
    aria-label="来源证据分页"
    :aria-busy="busy"
  >
    <button
      type="button"
      :disabled="busy || pagination.page === 1"
      @click="emit('page', pagination.page - 1)"
    >
      上一页
    </button>
    <span aria-live="polite">第 {{ pagination.page }} 页</span>
    <button
      type="button"
      :disabled="busy || !pagination.has_more"
      @click="emit('page', pagination.page + 1)"
    >
      下一页
    </button>
  </nav>
  <p v-if="error" role="status">{{ error }}</p>
</template>
