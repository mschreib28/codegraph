import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // Full-index integration tests run past 5s when files execute in parallel.
    testTimeout: 20000,
    include: ['__tests__/**/*.test.ts'],
    execArgv: ['--liftoff-only'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
  },
});
