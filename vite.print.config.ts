import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  resolve: {
    alias: { '@nimbalyst/extension-sdk': resolve('src/timeline/print-host.ts') },
  },
  publicDir: 'scripts/print',
  build: {
    outDir: 'dist/print',
    emptyOutDir: false,
    lib: {
      entry: 'src/timeline/print-entry.tsx',
      name: 'TrackerTimelinePrint',
      formats: ['iife'],
      fileName: () => 'renderer.js',
    },
  },
});
