import { defineConfig } from 'steiger';
import fsd from '@feature-sliced/steiger-plugin';

export default defineConfig([
  ...fsd.configs.recommended,
  {
    ignores: ['src/test-utils/**'],
  },
  {
    rules: {
      // Static font/CSS assets folder has no TypeScript entry point.
      // Explicit component/module imports remain allowed for Vite lazy chunk splitting and deterministic vi.mock test paths.
      'fsd/no-public-api-sidestep': 'off',
      'fsd/insignificant-slice': 'off',
      'fsd/segments-by-purpose': 'off',
    },
  },
  {
    files: ['src/shared/assets/**'],
    rules: {
      'fsd/public-api': 'off',
    },
  },
  {
    // Entities compose across sibling domain models (session, vault, drive-entry, storage),
    // while strictly forbidding imports from upper layers (enforced here and in eslint.config.js).
    files: ['src/entities/**'],
    rules: {
      'fsd/forbidden-imports': 'off',
      'fsd/no-higher-level-imports': 'error',
    },
  },
  {
    // Build-time @deployment-manifest adapter dynamically loads self-hosted Kasumi workspace routes and state.
    files: ['src/shared/config/deployment-manifest.self-hosted.ts'],
    rules: {
      'fsd/forbidden-imports': 'off',
    },
  },
]);
