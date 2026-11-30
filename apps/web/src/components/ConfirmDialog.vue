<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { canConfirm } from "../ui/state-contract";
const props = withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    description: string;
    impact: string;
    confirmLabel?: string;
    cancelLabel?: string;
    destructive?: boolean;
    confirmationText?: string;
    busy?: boolean;
    busyLabel?: string;
    statusMessage?: string;
    statusRequestId?: string;
  }>(),
  {
    confirmLabel: "确认",
    cancelLabel: "取消",
    destructive: false,
    confirmationText: "",
    busy: false,
    busyLabel: "处理中…",
    statusMessage: "",
    statusRequestId: "",
  },
);
const emit = defineEmits<{ confirm: []; cancel: [] }>();
const acknowledged = ref(false),
  typedText = ref(""),
  dialog = ref<HTMLElement | null>(null),
  cancelButton = ref<HTMLButtonElement | null>(null);
let returnFocus: HTMLElement | null = null;
let previousBodyOverflow: string | null = null;
const enabled = computed(
  () =>
    !props.busy &&
    canConfirm({
      destructive: props.destructive,
      acknowledged: acknowledged.value,
      confirmationText: props.confirmationText,
      typedText: typedText.value,
    }),
);
function lockPageScroll() {
  if (previousBodyOverflow !== null) return;
  previousBodyOverflow = document.body.style.overflow;
  document.body.style.overflow = "hidden";
}
function unlockPageScroll() {
  if (previousBodyOverflow === null) return;
  document.body.style.overflow = previousBodyOverflow;
  previousBodyOverflow = null;
}
watch(
  () => props.open,
  async (open) => {
    if (open) {
      lockPageScroll();
      const active = document.activeElement;
      returnFocus = active instanceof HTMLElement ? active : null;
      acknowledged.value = false;
      typedText.value = "";
      await nextTick();
      cancelButton.value?.focus();
      return;
    }
    unlockPageScroll();
    await nextTick();
    returnFocus?.focus();
    returnFocus = null;
  },
  { immediate: true },
);
onBeforeUnmount(unlockPageScroll);
function cancel() {
  if (props.busy) return;
  emit("cancel");
}
function keydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    event.preventDefault();
    if (!props.busy) cancel();
    return;
  }
  if (event.key !== "Tab" || !dialog.value) return;
  const focusable = [
    ...dialog.value.querySelectorAll<HTMLElement>(
      "button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled])",
    ),
  ];
  if (!focusable.length) return;
  const first = focusable[0],
    last = focusable[focusable.length - 1];
  if (!first || !last) return;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}
</script>
<template>
  <Teleport to="body"
    ><div v-if="open" class="confirm-backdrop" @mousedown.self.prevent="cancel">
      <section
        ref="dialog"
        class="confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-description"
        @keydown="keydown"
      >
        <span :data-tone="destructive ? 'danger' : 'info'" aria-hidden="true">{{
          destructive ? "!" : "i"
        }}</span>
        <p>{{ destructive ? "HIGH IMPACT ACTION" : "CONFIRM ACTION" }}</p>
        <h2 id="confirm-title">{{ title }}</h2>
        <div id="confirm-description">{{ description }}</div>
        <aside>
          <strong>影响范围</strong>
          <p>{{ impact }}</p>
        </aside>
        <slot />
        <aside v-if="statusMessage" class="confirm-status" data-tone="danger" role="status">
          <strong>本次操作未完成</strong>
          <p>
            {{ statusMessage }} <code v-if="statusRequestId">{{ statusRequestId }}</code>
          </p>
        </aside>
        <label v-if="destructive" class="confirm-check"
          ><input
            v-model="acknowledged"
            type="checkbox"
          />我已阅读影响范围，并确认只处理上述对象</label
        ><label v-if="confirmationText" class="confirm-phrase"
          >输入 <code>{{ confirmationText }}</code> 继续<input
            v-model="typedText"
            autocomplete="off"
            :placeholder="confirmationText"
        /></label>
        <footer>
          <button ref="cancelButton" type="button" :disabled="busy" @click="cancel">
            {{ cancelLabel }}</button
          ><button
            class="confirm-submit"
            :class="{ 'is-danger': destructive }"
            type="button"
            :disabled="!enabled"
            @click="emit('confirm')"
          >
            {{ busy ? busyLabel : confirmLabel }}
          </button>
        </footer>
      </section>
    </div></Teleport
  >
</template>
