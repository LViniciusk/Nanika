<script setup lang="ts">
import { computed } from 'vue';
import { useRoute, RouterLink } from 'vue-router';

const route = useRoute();

const isUnimplemented = computed(() => {
  return route.query.unimplemented === 'true' || route.path === '/unimplemented';
});

const targetPath = computed(() => {
  return (route.query.target as string) || route.path;
});
</script>

<template>
  <div class="page-not-found">
    <div class="card" style="text-align: center; padding: 3rem 2rem">
      <div v-if="isUnimplemented">
        <span class="badge badge-warning" style="font-size: 0.875rem; margin-bottom: 1rem">
          Fail-Closed • R1
        </span>
        <h2>Funcionalidade Ainda Não Migrada</h2>
        <p
          style="
            margin-top: 1rem;
            color: var(--color-text-muted);
            max-width: 600px;
            margin-left: auto;
            margin-right: auto;
          "
        >
          A rota <code>{{ targetPath }}</code> pertence a módulos protegidos (Auth/Cofre/Drive) que
          ainda não foram migrados para o Vue 3 nesta Rodada R1.
        </p>
        <p style="margin-top: 0.5rem; color: var(--color-text-muted); font-size: 0.875rem">
          Em conformidade com os princípios de segurança, nenhuma autenticação falsa ou estado
          simulado é fornecido.
        </p>
      </div>
      <div v-else>
        <span class="badge badge-danger" style="font-size: 0.875rem; margin-bottom: 1rem">
          404 Not Found
        </span>
        <h2>Página Não Encontrada</h2>
        <p style="margin-top: 1rem; color: var(--color-text-muted)">
          O caminho <code>{{ route.path }}</code> não existe nesta aplicação.
        </p>
      </div>

      <div style="margin-top: 2rem">
        <RouterLink id="btn-back-home" to="/" class="btn">Voltar ao Início</RouterLink>
      </div>
    </div>
  </div>
</template>

<style scoped>
@media (max-width: 768px) {
  code {
    overflow-wrap: anywhere;
    word-break: break-word;
  }
}

@media (max-width: 480px) {
  .page-not-found {
    padding: 16px;
  }

  .card {
    padding: 28px 18px !important;
  }
}
</style>
