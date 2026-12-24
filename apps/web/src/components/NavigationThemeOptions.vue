<script setup lang="ts">
import { themes, type ThemeId } from "../design/theme";
defineProps<{ activeTheme: ThemeId }>();
const emit = defineEmits<{ choose: [theme: ThemeId]; more: [] }>();
</script>
<template>
  <button
    v-for="theme in themes"
    :key="theme.id"
    type="button"
    :aria-pressed="activeTheme === theme.id"
    @click="emit('choose', theme.id)"
  >
    <i :data-theme-dot="theme.id"></i
    ><span
      ><b>{{ theme.name }}</b
      ><small>{{ activeTheme === theme.id ? "当前主题 · " : "" }}{{ theme.caption }}</small></span
    >
  </button>
  <RouterLink to="/me?section=appearance" @click="emit('more')">更多外观设置</RouterLink>
</template>
