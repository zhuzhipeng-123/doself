import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web/reading',
  build: {
    outDir: '../../dist/web',
    emptyOutDir: true,
    // Rollup 4.64.0 stalls while tree-shaking the ReactDOM 19.1.1 production bundle.
    rollupOptions: { treeshake: false },
  },
});
