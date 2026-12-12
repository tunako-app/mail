import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Builds the SPA into web/dist, which the Nest app serves (the kit's `bootstrap` handles the SPA fallback).
// It reads its runtime settings from /config.json, so one build runs anywhere.
const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root,
  plugins: [react()],
  resolve: { dedupe: ['react', 'react-dom', '@tanstack/react-query'] },
  build: { outDir: 'dist', emptyOutDir: true },
  server: { port: 5173, proxy: { '/config.json': 'http://localhost:5105', '/api': 'http://localhost:5105' } },
});
