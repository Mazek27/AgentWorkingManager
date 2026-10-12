import { defineConfig } from 'vitest/config';

// Most tests use real SQLite (a freshly migrated DB per test), the fs and local HTTP servers. Unloaded each
// takes milliseconds, but on a busy machine (another suite or build, a slow Windows fs) the heaviest take a few
// seconds, too close to the 5 s default. The root `pnpm test` runs the package suites one after another so
// they do not compete for the CPU; this margin covers the remaining load.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
