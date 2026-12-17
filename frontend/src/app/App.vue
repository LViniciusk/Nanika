<script setup lang="ts">
import { RouterView } from 'vue-router';
</script>

<template>
  <div class="layout">
    <main class="route-content">
      <RouterView />
    </main>
  </div>
</template>

<style scoped>
.layout {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
}

.route-content {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 100vh;
}

@media (max-width: 768px) {
  .layout,
  .route-content {
    min-height: 100dvh;
  }
}
</style>
