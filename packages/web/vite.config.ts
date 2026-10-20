import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const serverPort = process.env.AWM_PORT ?? '4000';

/** `/node_modules/<one of pkgs>/` in a (posix-normalised) module id; pnpm's `.pnpm/<pkg>@<v>/node_modules/<pkg>/` too. */
const pkgs = (...names: string[]) => new RegExp(`/node_modules/(${names.join('|')})/`);

/**
 * Vendor chunks of the entry (the pages are already lazy route chunks, App.tsx): long-lived libraries are cached
 * apart from the app code, and no chunk passes Vite's 500 kB warning. Radix, dnd-kit and the Markdown stack are
 * left to Rollup, so what only lazy pages use (Select, Popover, dnd-kit, react-markdown) stays in their chunks.
 */
const VENDOR_CHUNKS: ReadonlyArray<readonly [string, RegExp]> = [
  ['react', pkgs('react', 'react-dom', 'scheduler', 'react-router', 'cookie', 'set-cookie-parser')],
  ['query', pkgs('@tanstack/query-core', '@tanstack/react-query')],
  ['zod', pkgs('zod')],
];

function vendorChunk(id: string): string | undefined {
  return VENDOR_CHUNKS.find(([, re]) => re.test(id))?.[0];
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    port: 5173,
    proxy: {
      // ws: true forwards the upgrade of GET /api/ws (live updates)
      '/api': { target: `http://localhost:${serverPort}`, changeOrigin: true, ws: true },
      '/mcp': { target: `http://localhost:${serverPort}`, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: { output: { manualChunks: vendorChunk } },
  },
});
