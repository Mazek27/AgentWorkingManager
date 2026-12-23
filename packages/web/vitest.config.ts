import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Node environment only: pure helpers and renderToStaticMarkup, no DOM needed.
export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.{ts,tsx}'],
    maxWorkers: 4, // several agents test on one machine; VITEST_MAX_WORKERS or --maxWorkers overrides
    // One retry: the live / rpc / notification / batching tests run on fake or real timers (setTimeout + waitFor),
    // which can miss a window on a loaded machine without any bug (AWM-487). Pure render tests are unaffected.
    retry: 1,
  },
});
