import { defineConfig } from 'vitest/config';

// Node environment only: pure helpers and renderToStaticMarkup, no DOM needed.
export default defineConfig({
  test: { environment: 'node', include: ['src/**/*.test.{ts,tsx}'] },
});
