import { defineConfig } from 'vitest/config'

function nodeProject(name: string) {
  return {
    test: {
      name,
      root: `packages/${name}`,
      environment: 'node',
      globals: true,
      clearMocks: true,
      include: ['src/**/*.test.ts'],
    },
  }
}

export default defineConfig({
  test: {
    projects: [nodeProject('core'), nodeProject('server'), 'packages/web'],
    coverage: {
      provider: 'v8',
      enabled: false,
      include: ['packages/*/src/**'],
      reportsDirectory: './coverage',
      reporter: ['json-summary', 'text', 'lcov'],
    },
  },
})
