<script setup lang="ts">
import { onBeforeUnmount, onDeactivated, onMounted, ref, useId } from "vue";
import AppIcon from "./AppIcon.vue";

defineProps<{ label: string }>();
const id = `platform-help-${useId()}`;
const trigger = ref<HTMLButtonElement>();
const panel = ref<HTMLElement>();
const supported = ref(false);
const expanded = ref(false);
let pinned = false;
let timer: ReturnType<typeof setTimeout> | undefined;
function cancelClose() {
  clearTimeout(timer);
}
function position() {
  if (!expanded.value || !trigger.value || !panel.value) return;
  const box = trigger.value.getBoundingClientRect();
  const width = Math.min(336, window.innerWidth - 32);
  const height = panel.value.getBoundingClientRect().height;
  panel.value.style.width = `${width}px`;
  panel.value.style.left = `${Math.max(16, Math.min(box.left, window.innerWidth - width - 16))}px`;
  const below = box.bottom + 8;
  panel.value.style.top = `${Math.max(16, Math.min(below, window.innerHeight - height - 16))}px`;
}
function reveal() {
  cancelClose();
  if (!supported.value || !panel.value || expanded.value) return;
  panel.value.showPopover();
  expanded.value = true;
  position();
}
function hide() {
  cancelClose();
  if (supported.value && panel.value?.matches(":popover-open")) panel.value.hidePopover();
  expanded.value = false;
  pinned = false;
}
function closeLater() {
  cancelClose();
  timer = setTimeout(() => {
    if (
      !pinned &&
      !panel.value?.matches(":hover") &&
      !trigger.value?.matches(":hover") &&
      !panel.value?.contains(document.activeElement) &&
      document.activeElement !== trigger.value
    )
      hide();
  }, 150);
}
function click() {
  if (pinned) hide();
  else {
    reveal();
    pinned = true;
  }
}
function sync(event: Event) {
  expanded.value = (event as ToggleEvent).newState === "open";
  if (!expanded.value) pinned = false;
}
onMounted(() => {
  supported.value = typeof HTMLElement.prototype.showPopover === "function";
  window.addEventListener("resize", position);
  window.addEventListener("scroll", position, true);
});
onDeactivated(hide);
onBeforeUnmount(() => {
  cancelClose();
  window.removeEventListener("resize", position);
  window.removeEventListener("scroll", position, true);
});
</script>

<template>
  <span v-if="supported" class="platform-help">
    <button
      ref="trigger"
      type="button"
      class="platform-help__trigger"
      title=""
      :aria-label="label"
      :aria-controls="id"
      :aria-expanded="expanded"
      :aria-details="id"
      :popovertarget="id"
      popovertargetaction="show"
      @click.prevent="click"
      @pointerenter="reveal"
      @pointerleave="closeLater"
      @focus="reveal"
      @blur="closeLater"
      @keydown.esc="hide"
    >
      <AppIcon name="help" :size="17" />
    </button>
    <aside
      :id="id"
      ref="panel"
      class="platform-help__panel"
      popover="auto"
      role="note"
      :aria-label="label"
      @toggle="sync"
      @pointerenter="cancelClose"
      @pointerleave="closeLater"
      @focusin="cancelClose"
      @focusout="closeLater"
    >
      <strong>{{ label }}</strong>
      <div><slot /></div>
    </aside>
  </span>
  <details v-else class="platform-help platform-help--fallback">
    <summary :aria-label="label" title=""><AppIcon name="help" :size="17" /></summary>
    <div class="platform-help__fallback">
      <strong>{{ label }}</strong
      ><slot />
    </div>
  </details>
</template>

<style scoped>
.platform-help {
  display: inline-flex;
  vertical-align: middle;
  flex: 0 0 auto;
}
.platform-help__trigger,
.platform-help--fallback > summary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  width: 44px;
  min-width: 44px;
  height: 44px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--so-text-muted);
  cursor: pointer;
}
.platform-help__trigger:hover,
.platform-help--fallback > summary:hover {
  color: var(--so-primary);
  background: var(--so-panel-soft);
}
.platform-help__trigger:focus-visible,
.platform-help--fallback > summary:focus-visible {
  outline: 2px solid var(--so-focus, var(--so-primary));
  outline-offset: 2px;
}
.platform-help__panel,
.platform-help__fallback {
  box-sizing: border-box;
  padding: 14px 16px;
  border: 1px solid var(--so-border-strong);
  border-radius: 8px;
  background: var(--so-panel);
  color: var(--so-text);
  font:
    13px/1.65 "Microsoft YaHei",
    sans-serif;
  overflow-wrap: anywhere;
  text-align: left;
}
.platform-help__panel {
  position: fixed;
  inset: auto;
  margin: 0;
  max-width: calc(100vw - 32px);
  max-height: min(360px, 60dvh);
  overflow: auto;
}
.platform-help__panel strong,
.platform-help__fallback strong {
  display: block;
  margin-bottom: 6px;
}
.platform-help__panel :deep(p) {
  margin: 0;
  font-size: inherit;
  color: inherit;
}
.platform-help--fallback {
  position: relative;
}
.platform-help--fallback > summary {
  list-style: none;
}
.platform-help--fallback > summary::-webkit-details-marker {
  display: none;
}
.platform-help__fallback {
  position: absolute;
  top: 100%;
  right: 0;
  z-index: 5;
  width: min(336px, 80vw);
}
</style>
