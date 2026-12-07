import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter, type RouteRecordRaw } from 'vue-router';
import { defineComponent } from 'vue';
import NotFoundPage from './NotFoundPage.vue';

const DummyHome = defineComponent({ template: '<div class="dummy-home" />' });

const testRoutes: RouteRecordRaw[] = [
  { path: '/', name: 'home', component: DummyHome },
  { path: '/unimplemented', name: 'unimplemented', component: NotFoundPage },
  { path: '/:pathMatch(.*)*', name: 'not-found', component: NotFoundPage },
];

async function mountAt(location: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: testRoutes,
  });
  await router.push(location);
  await router.isReady();
  const wrapper = mount(NotFoundPage, {
    global: {
      plugins: [router],
    },
  });
  return { wrapper, router };
}

describe('NotFoundPage.vue', () => {
  it('renders generic 404 details and home link for unknown paths', async () => {
    const { wrapper } = await mountAt('/rota-inexistente');

    expect(wrapper.find('.badge-danger').text()).toBe('404 Not Found');
    expect(wrapper.find('h2').text()).toBe('Página Não Encontrada');
    expect(wrapper.find('code').text()).toBe('/rota-inexistente');

    const homeLink = wrapper.find('#btn-back-home');
    expect(homeLink.exists()).toBe(true);
    expect(homeLink.attributes('href')).toBe('/');
    expect(homeLink.text()).toBe('Voltar ao Início');
  });

  it('renders fail-closed unimplemented view for /unimplemented route', async () => {
    const { wrapper } = await mountAt('/unimplemented');

    expect(wrapper.find('.badge-warning').text()).toContain('Fail-Closed');
    expect(wrapper.find('h2').text()).toBe('Funcionalidade Ainda Não Migrada');
    expect(wrapper.find('code').text()).toBe('/unimplemented');
  });

  it('displays explicit target query parameter when unimplemented=true', async () => {
    const { wrapper } = await mountAt('/qualquer?unimplemented=true&target=%2Fdrive%2Fsecret');

    expect(wrapper.find('.badge-warning').text()).toContain('Fail-Closed');
    expect(wrapper.find('code').text()).toBe('/drive/secret');
  });
});
