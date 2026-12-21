import config from '../vite.config';

export default {
  ...config,
  test: {
    ...config.test,
    include: [
      'benchmarks/transfer.spec.ts',
      'benchmarks/kasumi.spec.ts',
      'benchmarks/catalog.spec.ts',
    ],
    reporters: ['verbose'],
    silent: false,
    testTimeout: 120_000,
  },
};
