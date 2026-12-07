<script setup lang="ts">
import type { MarkdownInline } from '../lib/markdown-parser';

defineProps<{
  inlines: MarkdownInline[];
}>();
</script>

<template>
  <template v-for="(token, idx) in inlines" :key="idx">
    <code v-if="token.type === 'code'" class="md-inline-code">{{ token.text }}</code>
    <strong v-else-if="token.type === 'strong'">{{ token.text }}</strong>
    <em v-else-if="token.type === 'em'">{{ token.text }}</em>
    <a
      v-else-if="token.type === 'link' && token.href"
      :href="token.href"
      class="md-link"
      target="_blank"
      rel="noopener noreferrer"
    >
      {{ token.label }}
    </a>
    <span v-else-if="token.type === 'link'" class="md-blocked-link">{{ token.label }}</span>
    <img
      v-else-if="token.type === 'image' && token.src"
      class="md-inline-image"
      :src="token.src"
      :alt="token.alt"
      loading="lazy"
      decoding="async"
    />
    <span v-else-if="token.type === 'image'" class="md-image-placeholder">
      [Imagem não exibida: {{ token.alt }}]
    </span>
    <template v-else>{{ token.text }}</template>
  </template>
</template>
