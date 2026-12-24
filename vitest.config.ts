import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'packages/cli-bridge/tests/**/*.test.ts'],
    clearMocks: true,
  },
});
