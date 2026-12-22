import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    maxWorkers: 4, // several agents test on one machine; VITEST_MAX_WORKERS or --maxWorkers overrides
  },
});
