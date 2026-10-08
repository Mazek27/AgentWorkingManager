import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Node environment only: pure helpers and renderToStaticMarkup, no DOM needed.
export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: { environment: 'node', include: ['src/**/*.test.{ts,tsx}'] },
});
