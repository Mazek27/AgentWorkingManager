import { configDefaults, defineConfig } from 'vitest/config';

// The tests spawn real node processes (hooks, awm-doc) and git. Under load (another suite or build on the
// machine; the root `pnpm test` runs the package suites one after another) a single spawn can take seconds,
// so the 5 s default flakes without any bug.
// hooks/monitor/** holds the engine-run mod and its tests (`claude plugin test plugin`), never vitest's.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    exclude: ['hooks/monitor/**', ...configDefaults.exclude],
  },
});
