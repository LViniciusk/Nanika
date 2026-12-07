import { fileURLToPath, URL } from 'node:url';
import { defineConfig as defineViteConfig, mergeConfig } from 'vite';
import { defineConfig as defineVitestConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';

const backendTarget = process.env.NANIKA_E2E_BACKEND_URL || 'http://127.0.0.1:8080';
const allowedHosts = (process.env.NANIKA_DEV_ALLOWED_HOSTS || '')
  .split(',')
  .map((host) => host.trim())
  .filter(Boolean);
const rawDeploymentMode = (process.env.VITE_DEPLOYMENT_MODE || 'public').trim().toLowerCase();
if (rawDeploymentMode !== 'public' && rawDeploymentMode !== 'self-hosted') {
  throw new Error(
    `Invalid VITE_DEPLOYMENT_MODE="${rawDeploymentMode}". Expected "public" or "self-hosted".`,
  );
}
const deploymentManifestFile =
  rawDeploymentMode === 'self-hosted'
    ? './src/shared/config/deployment-manifest.self-hosted.ts'
    : './src/shared/config/deployment-manifest.public.ts';

function vendorCryptoChunk(id: string): string | undefined {
  if (id.includes('/node_modules/') && id.includes('libsodium')) {
    return 'vendor-crypto';
  }
  return undefined;
}

const viteConfig = defineViteConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@deployment-manifest': fileURLToPath(new URL(deploymentManifestFile, import.meta.url)),
    },
  },
  worker: {
    format: 'es',
    rollupOptions: {
      output: { manualChunks: vendorCryptoChunk },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const cryptoChunk = vendorCryptoChunk(id);
          if (cryptoChunk) return cryptoChunk;

          if (id.includes('node_modules')) {
            if (id.includes('/vue/') || id.includes('/@vue/') || id.includes('vue-router')) {
              return 'vendor-vue';
            }
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    host: 'localhost',
    ...(allowedHosts.length > 0 ? { allowedHosts } : {}),
    proxy: {
      '/backend': {
        target: backendTarget,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/backend/, ''),
        // Dev over HTTP: o backend de produção/dev pode marcar o cookie como
        // Secure; removemos o atributo apenas no proxy local para o navegador
        // persistir a sessão entre F5s. Builds de produção não usam este proxy.
        configure: (proxy) => {
          proxy.on('proxyRes', (proxyRes) => {
            const cookies = proxyRes.headers['set-cookie'];
            if (!cookies) return;
            proxyRes.headers['set-cookie'] = cookies.map((cookie) =>
              cookie.replace(/;\s*Secure/gi, ''),
            );
          });
        },
      },
    },
  },
});

export default mergeConfig(
  viteConfig,
  defineVitestConfig({
    test: {
      globals: true,
      clearMocks: true,
      testTimeout: 15000,
      environment: 'jsdom',
      include: ['src/**/*.{test,spec}.ts'],
      coverage: {
        provider: 'istanbul',
        reportsDirectory: 'coverage',
        reporter: ['text', 'json-summary', 'html'],
        include: ['src/**/*.{ts,vue}'],
        exclude: [
          'src/**/*.spec.ts',
          'src/**/*.d.ts',
          'src/main.ts',
          'src/shared/types/**',
          'src/test-utils/**',
          'src/**/__fixtures__/**',
          // Browser-only media streaming is exercised by the Playwright e2e suite.
          'src/core/drive/video-stream.ts',
          // Web Worker entrypoints run in a worker scope, not in jsdom.
          'src/**/*.worker.ts',
        ],
        thresholds: {
          statements: 80,
          branches: 75,
          functions: 80,
          lines: 80,
        },
      },
    },
  }),
);
