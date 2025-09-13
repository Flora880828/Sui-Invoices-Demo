import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react-swc'

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'fix-wasm-mime',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url && /\.wasm($|\?)/.test(req.url)) {
            res.setHeader('Content-Type', 'application/wasm')
          }
          next()
        })
      },
    },
  ],
  define: {
    'process.env': {},
    global: 'globalThis',
  },
  resolve: {
    alias: { buffer: 'buffer' },
    conditions: ['browser'],
    dedupe: ['react', 'react-dom'],
  },
  optimizeDeps: {
    esbuildOptions: {
      define: { global: 'globalThis' },
    },
  },
  assetsInclude: ['**/*.wasm'],
})