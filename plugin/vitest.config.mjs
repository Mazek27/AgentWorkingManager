import { configDefaults, defineConfig } from 'vitest/config';

// The tests spawn real node processes (hooks, awm-doc) and git. Under load (another suite or build on the
// machine; the root `pnpm test` runs the package suites one after another) a single spawn can take seconds,
// so the 5 s default flakes without any bug.
// hooks/monitor/** holds the engine-run mod and its tests (`claude plugin test plugin`), never vitest's.
// tsconfig.json extends a file the engine lays only under --plugin-dir; vite must not resolve it for the lib/*.ts tests.
export default defineConfig({
  esbuild: { tsconfigRaw: '{}' },
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    exclude: ['hooks/monitor/**', ...configDefaults.exclude],
  },
});
