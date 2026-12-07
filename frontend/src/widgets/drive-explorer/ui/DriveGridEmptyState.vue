<script setup lang="ts">
defineProps<{
  text: string;
}>();
</script>

<template>
  <div class="grid-empty-state" role="status">
    {{ text }}
  </div>
</template>

<style scoped>
.grid-empty-state {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 220px;
  padding: 24px;
  color: var(--default-workspace-muted);
  font-size: 13px;
}
</style>
