import solidPlugin from '@solidjs/vite-plugin'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [tailwindcss(), solidPlugin()],
  build: {
    target: 'esnext',
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'katex', test: /[\\/]node_modules[\\/](?:.*\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?katex[\\/]/ },
            {
              name: 'markdown',
              test: /[\\/]node_modules[\\/](?:.*\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?marked(?:-cjk-friendly)?[\\/]/,
            },
            {
              name: 'solid',
              test: /[\\/]node_modules[\\/](?:.*\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?(?:solid-js|@solidjs)[\\/]/,
            },
          ],
        },
      },
    },
  },
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:3847',
    },
  },
})
