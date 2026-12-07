<script setup lang="ts">
withDefaults(
  defineProps<{
    label: string;
    icon: string;
    disabled?: boolean;
  }>(),
  {
    disabled: false,
  },
);

defineEmits<{ open: [opener: HTMLElement] }>();
</script>

<template>
  <button
    class="drive-card"
    type="button"
    :disabled="disabled"
    @click="$emit('open', $event.currentTarget as HTMLElement)"
  >
    <slot name="icon">
      <span class="material-symbols-outlined drive-icon" aria-hidden="true">{{ icon }}</span>
    </slot>
    <span class="drive-details">
      <span class="drive-name" :title="label">{{ label }}</span>
      <slot />
    </span>
  </button>
</template>

<style scoped>
.drive-card {
  display: flex;
  align-self: start;
  align-items: center;
  gap: 12px;
  width: 100%;
  min-width: 280px;
  max-width: 360px;
  min-height: 92px;
  padding: 12px;
  border: 1px solid transparent;
  border-radius: 0;
  background: transparent;
  color: var(--default-text);
  text-align: left;
  cursor: pointer;
}

.drive-card:not(:disabled):hover,
.drive-card:not(:disabled):focus-visible {
  border-color: var(--default-border-strong);
  outline: 1px solid var(--default-accent);
  background: var(--default-hover);
}

.drive-card:disabled {
  opacity: 0.62;
  cursor: default;
}

.drive-icon {
  flex: 0 0 52px;
  font-size: 52px;
  color: var(--default-muted);
}

.drive-details {
  display: grid;
  flex: 1;
  min-width: 0;
  gap: 4px;
}

.drive-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 14px;
}

@media (max-width: 768px) {
  .drive-card {
    min-width: 0;
    max-width: none;
  }
}
</style>
