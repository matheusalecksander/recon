import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The browser only talks to /api, so the API needs no CORS. `ws: true` covers /api/jobs/:id/events.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        ws: true,
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
  },
});
