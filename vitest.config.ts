import { availableParallelism } from 'node:os'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/.git/**', '**/dist/**'],
    setupFiles: ['test/setup.ts'],
    testTimeout: 20_000,
    // Many files start Chrome several times. More of them side by side make each test slower, and the
    // whole run no faster.
    maxWorkers: Math.max(1, Math.min(4, availableParallelism() - 1)),
  },
})
