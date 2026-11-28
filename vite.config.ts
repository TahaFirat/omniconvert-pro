import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  base: './',
  build: {
    outDir: 'dist',
    sourcemap: false,
    target: 'es2022',
  },
  optimizeDeps: {
    include: ['@pdf-lib/fontkit', 'pdf-lib'],
  },
  server: {
    port: 5173,
    strictPort: true,
  },
});
