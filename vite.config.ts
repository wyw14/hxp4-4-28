import { defineConfig } from 'vite';

export default defineConfig({
  root: '.',
  server: {
    port: 5128,
    strictPort: true,
    open: true
  }
});